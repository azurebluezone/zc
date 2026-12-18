#!/usr/bin/env node
"use strict";
// =============================================================================
// ZombieCoder — thin api.js (the new entry).
//
// This REPLACES the old 19,053-line api.js monolith. The old file held
// everything inline: env, routing, providers, agents, tools, memory,
// syllabus, HTTP. This file holds almost nothing: it boots the modules
// (lib/ + modules/ + provider/) and serves HTTP. If a module is correct,
// it is imported here; nothing that lives in a module stays here.
//
// Flow (the main stream, nothing else):
//   user input -> routeSingle (modules/mission) -> provider chat (provider/)
//   -> tool loop (modules/tool-loop, when the model calls a tool) ->
//   verifySingle (modules/mission) -> user. Mission input takes the mission
//   path: selectMissionAgents -> parallel calls -> debate/challenge ->
//   combiner -> user. The Phase D executor itself is SYNCHRONOUS by
//   design (its runAgent seam returns a string); a live server cannot
//   call a network provider synchronously, so this entry drives the
//   same router/verifier pieces ASYNCHRONOUSLY. The executor stays the
//   reference for the sync path (tests); the entry is the async driver.
//   Provider calls fall back (provider/provider-health): every provider that serves
//   the model is tried in priority order, skipping unhealthy and
//   rate-limited ones.
//
// Boot log: every boot step prints one line — step, ok/fail, milliseconds.
// A stuck boot stops at the step that failed, with the step name. That is
// the log function the join asked for: start it, read the log, fix where
// it sticks.
//
// [P0] AUTH (Phase M, gaps #120-123). /health and / are public; every
// other route needs a Bearer session token or an x-api-key header.
// On first boot (no users yet) an admin user is created and its key is
// printed ONCE in the boot log — save it, it is never shown again.
// Do not expose this port to the internet without a reverse proxy
// (Caddy) in front of it. Bind is loopback by default (BIND_HOST).
//
// Env (single source of truth, lib/env.js DEFAULTS):
//   PORT, BIND_HOST, DATA_DIR — server + data.
//   <PROVIDER>_MODELS — models per provider, e.g. GROQ_MODELS,
//     GEMINI_MODELS, OLLAMA_MODELS (comma-separated, parsed by
//     provider/models/models-seed.js). No models in env = no models served,
//     and /v1 fails cleanly with model-not-found instead of guessing.
//   <PROVIDER>_BASE, <PROVIDER>_API_KEY — provider endpoint + key,
//     e.g. GROQ_BASE, GROQ_API_KEY (provider/defaults.js).
//   CUSTOM_PROVIDER_<N>_URL / _KEY / _MODELS — any OpenAI-compatible
//     endpoint (a llama.cpp server, vLLM, LM Studio, a self-hosted
//     gateway). Id is custom_<N>. The URL must include /v1. There is
//     NO builtin "llamacpp" or "openai" id — a llama.cpp endpoint is
//     a custom_N provider (the OpenAI adapter speaks its protocol).
//   ZC_MODEL — deployment model override: when the routed agent's own
//     model (persona modelReal) is not served here, this model is used
//     instead, but only if it IS served. Still fails closed when
//     neither is served. This is how a deployment that serves one local
//     model (e.g. gemma4-coding-Q4_K_M) answers for agents whose
//     persona names a different model.
//   No model/agent/provider name is hardcoded here: names come from
//   the DB (seeded from env + agent files + persona JSONs) or fail.
// =============================================================================

const fs = require("fs");
const path = require("path");
const http = require("http");
const crypto = require("node:crypto");
const { DatabaseSync } = require("node:sqlite");

const { loadProcessEnv, DEFAULTS, resolveRuntimePaths } = require("./lib/env");
const { limit: sizeLimit, trimMessages } = require("./lib/size-budget");
const { boot, loadDisabledState } = require("./provider/models/boot-wiring");
const { loadDbProviders, syncProviders } = require("./provider/models/provider-mirror");
const { syncAgentProviders } = require("./lib/foundation/bootstrap-seed");
const secretStore = require("./lib/secret-store");
const moduleCatalog = require("./lib/module-catalog");
// Phase Y (#20): provider admin — save/test/sync/validate/delete.
const {
  createProviderAdmin,
  buildEnvProviders,
  mergeProviders,
  unionModelRows,
  PROVIDER_TYPES,
  PROVIDER_TRANSPORTS,
} = require("./provider/provider-admin/provider-admin");
// Default provider: DB flag > env DEFAULT_PROVIDER > priority order.
const {
  ensureIsDefaultColumn,
  seedDefaultProvider,
  resolveDefaultProviderId,
  orderDefaultFirst,
} = require("./provider/default-provider");
const { resolveModel } = require("./provider/models/model-registry");
const { isModelMapped, resolveServiceModel, seedServiceGroups } = require("./lib/service-mapping");
const { checkLeak, stripRealNames } = require("./provider/models/model-mask");
const { hasLeak, scrubLeak, buildTrustHeaders, HSTS_VALUE } = require("./modules/client-trust/client-trust");
const sseWire = require("./lib/sse-wire");
const { configForId, chat, chatStream, embeddings, setDatabase } = require("./provider/index");
const {
  routeSingle,
  verifySingle,
  verifyCodeClaims,
} = require("./modules/mission/mission-router");
const { executeMission } = require("./modules/mission/mission-executor");
// Phase C: one dispatcher tool per session (the model never sees the catalog).
const { createSession, buildDispatcherTool, dispatch } = require("./modules/tool-dispatcher/tool-dispatcher");
// Phase BA: one MCP route. tools/list exposes a single dispatch_tool whose
// schema is generated from the register; tools/call (HTTP + WS) unwraps
// that one tool and runs the shared dispatcher loop.
const {
  buildToolRegister,
  buildDispatchTool,
  executeToolCall,
} = require("./modules/mcp-dispatch/mcp-dispatch");
// Phase L: the tool execution loop (P0 gap #23).
const { createToolLoop } = require("./modules/tool-loop/tool-loop");
// The one API tool registry: individual ZC_TOOL modules + authentic schema.
const apiTools = require("./modules/api-tools/registry");
const BUILTIN_TOOLS = apiTools.definitions;
const createBuiltinExecutor = apiTools.createExecutor;
// Phase M: auth (P0 gaps #120-123) — users, api keys, sessions.
const { createAuth, createLoginLimiter } = require("./modules/auth/auth");
// Phase N: provider fallback + health ledger + rate-limit state (P1 gaps
// #14, #15, #21, #77, #78, #127).
const { createProviderHealth, resolveAllProviders } = require("./provider/provider-health/provider-health");
const { initNoteStore } = require("./lib/note-store");
const {
  collectBootSnapshot,
  saveBootSnapshotOnce,
} = require("./lib/boot-snapshot");
// Phase P: streaming SSE + POST routes. The modules already exist; these
// requires only wire them into the thin entry.
const { antiDoteMonitor } = require("./modules/anti-dote");
const { ensureServerWorkspace, registerWorkspace } = require("./modules/workspace-adapter");
const { ensureSyllabus, readSyllabus } = require("./modules/syllabus");
const webInterpreter = require("./modules/web/web-interpreter");
const fsScope = require("./lib/fs-scope");
// Phase Q: usage tracking (P1 gap #22) + tool on/off store (#93) + admin
// observability (#92/#95/#127).
const { createUsageTracker } = require("./modules/usage-tracking/usage-tracking");
// Phase R: the context pack (the tray) — the 3-layer context loader
// (SSOT + syllabus + agent memory) + client list persistence (#29/#32/#33/#34).
const { createContextPack } = require("./modules/context-pack/context-pack");
// Phase AN: SSOT status (P2 gap #124) — describe what the gateway
// actually has (read side + honest auto-SSOT partial), never invent it.
const { describeSsotGateway, describeProjectSsot } = require("./modules/ssot-status/ssot-status");
// Phase S: real web search (P1 gap #46) — DuckDuckGo HTML, no API key.
const { createWebSearch } = require("./modules/web-search/web-search");
const { createUserCache } = require("./modules/user-cache/user-cache");
const { createGitRuntime } = require("./modules/git-runtime/git-runtime");
const { createLockLog } = require("./modules/locks/locks");
const { searchSessions, MAX_QUERY_LENGTH } = require("./modules/session-search/session-search");
// Phase AD: narrow CORS (P2 gap #62) — explicit origin allowlist.
const { createCors } = require("./modules/cors/cors");
// Phase X: auto-setup (P2 gap #10) — .zombie editor config.
const { createAutoSetup, MCP_TIMEOUT_MS } = require("./modules/auto-setup/auto-setup");
// Phase Z: agent-call markers (P2 gap #39) — [CALL:agent-id] task [/CALL].
const { createAgentCaller } = require("./modules/agent-call/agent-call");
const { collectUdsPaths } = require("./transport/uds-gateway");
// Phase U: WebSocket transport (P1 gap #71) — RFC 6455, zero-dependency.
const { createWebSocketUpgradeHandler } = require("./transport/websocket");
// Phase AE: transport adapter (P2 gap #68) — one place that binds
// tcp/ws/uds and applies the shared gates.
const { createTransportAdapter } = require("./transport/transport-adapter");
const { createPusher } = require("./modules/pusher/pusher");
const { compactSystemInfo } = require("./lib/system-info");
const { getIdentity, identityMetadata, identityPromptBlock } = require("./modules/system-identity");
const { getDomainConfig, detectDomain } = require("./lib/domain-config");
const { loadAgents, resolveAgent, syncAgentPersonas } = require("./modules/agents");
const adminRoutes = require("./lib/admin-routes");
const connectors = require("./lib/connectors");
const registration = require("./lib/registration");
const { loadAgentFiles } = require("./agent/index");
const { manifest: toolsManifest } = require("./lib/tools-manifest");
const createSessionRegistry = require("./lib/session-registry");
const { SessionStore } = require("./modules/sessions");
const { createWorkingDirManager } = require("./modules/web/working-dir");
const { createNodeFsSeam } = require("./modules/web/node-fs-seam");
const { createProjectMemory } = require("./modules/project-memory");
const { workspaceFingerprint, readTextCached, ensureWorkspacePaths } = require("./modules/workspace");
const urlGuard = require("./lib/url-guard");
const { createMcpRegistry } = require("./modules/mcp-registry/mcp-registry");
const { normalize, DIALECTS } = require("./normalizer/index");
const { createNormalizeResponse } = require("./normalizer/api-response");
const normalizeApiResponse = createNormalizeResponse({});
const { resolveSetting, ConfigError, getRuntimeConfig, getRuntimeValue, setRuntimeConfigValue, MUTABLE_RUNTIME_KEYS } = require("./modules/config");
const { runDbRetention, RETENTION_INTERVAL_MS } = require("./modules/db-retention");
// Phase AS: OpenAI-compatible completion surface — the token estimator
// (usage fallback when a provider reports no usage), the bounded upload
// store, the MCP wire contract for POST /mcp, and the multipart parser
// for the upload route. Only estimateTokens/estimateMessages are used
// from system-prompt.js (gap #42 becomes PARTIAL — buildSystemPrompt
// and fitPrompt stay unwired); chat-upload wires gap #118;
// mcp-protocol wires gap #108.
const { estimateTokens, estimateMessages } = require("./modules/system-prompt");
const { saveUpload, resolveAttachments, buildAttachmentParts } = require("./modules/chat-upload");
const { parseMultipart, parseBoundary } = require("./modules/multipart");
const { negotiateProtocolVersion, buildInitializeResult, bootstrapWorkspace } = require("./modules/mcp-protocol");

const VERSION = require("./package.json").version;
const APP_ROOT = __dirname;

// Phase AP (D-04): the admin-routes module tracks disabled models in a
// Set it owns via ctx. Seeded from the DB at boot (models WHERE
// enabled = 0) so a restart does not forget a disable; the module
// updates it on every POST /api/admin/models toggle.
const adminDisabledModels = new Set();

// Providers boot reads models from. The list is built by
// provider-admin.buildEnvProviders (builtins in provider/defaults.js
// BUILTINS order, then every custom_N in env); the model NAMES come
// from env, never from here. Only ids configForId() can resolve belong
// in that list. "llamacpp" and "openai" are NOT builtins — a llama.cpp
// endpoint is a custom_N provider; its config would otherwise resolve
// to an empty baseUrl and every call would fail with "Invalid URL".

// ─── Boot log ──────────────────────────────────────────────────────────
// One line per step. A failure prints FAIL with the step name and the
// process stops there — the next step never runs on a broken boot.
function bootLog(step, status, detail, ms) {
  const line = "[BOOT] " + step.padEnd(12) + " " + status +
    (ms != null ? " (" + ms + "ms)" : "") +
    (detail ? " — " + detail : "");
  if (status === "FAIL") console.error(line);
  else console.log(line);
}

function bootStep(step, fn) {
  const t0 = Date.now();
  try {
    const detail = fn();
    bootLog(step, "ok", detail, Date.now() - t0);
    return true;
  } catch (e) {
    bootLog(step, "FAIL", e && e.message ? e.message : String(e), Date.now() - t0);
    throw e;
  }
}

// ─── State (built once at boot, read by every request) ─────────────────
const state = {
  db: null,
  served: [],
  pool: [],
  personas: {},
  port: 0,
  host: "",
  auth: null,
  health: null,
  // Phase O (API integration): singletons created once at boot.
  sessions: null,      // session registry (GET /api/clients, /api/sessions)
  sessionStore: null,  // SessionStore (GET /api/sessions store stats)
  mcp: null,           // MCP client manager (GET /api/mcp-clients)
  workingDir: null,    // working-dir manager (GET /api/syllabus, /api/ssot, /api/memory)
  projectMemory: null, // project memory (GET /api/memory)
  contextPack: null, // context pack (Phase R: SSOT + syllabus + agent memory + clients)
  webSearch: null,   // web search adapter (Phase S: gap #46, DuckDuckGo HTML)
  userCache: null,   // cross-session user cache (Phase W: gap #7, files in CACHE_DIR)
  gitRuntime: null,  // git content sync (Phase AA: gap #45, admin-triggered only)
  lockLog: null,     // lock log (Phase AC: gap #60, daily JSON files in LOCK_DIR)
  cors: null,        // CORS origin allowlist (Phase AD: gap #62, explicit allowlist + loopback self-origin)
  pusher: null,      // in-house SSE pusher (Phase AF: gap #72, GET /api/events, channel mission-barisal)
  transport: null,   // transport adapter (Phase AE: gap #68; GET /api/transports reads its describePublic(), Phase AG #79)
  setup: null,       // Phase X auto-setup results (gap #10, .zombie files)
  connectRequireApiKey: true, // Phase V (#132): read at boot from CONNECT_REQUIRE_API_KEY, default true
  providerAdmin: null, // Phase Y (#20): provider admin (save/test/sync/delete)
  identity: null,      // loaded identity.json (GET /identity; null = missing)
  startedAt: "",
};

// Phase AD (#62): fail-closed CORS default — used when the server is
// created without a boot (tests, embeds). Empty allowlist = deny all
// non-loopback cross-origin requests.
const DEFAULT_CORS = createCors({ allowedOrigins: "", appUrl: "" });

function loadPersonas(personasDir) {
  const pool = [];
  const byId = {};
  for (const file of fs.readdirSync(personasDir).sort()) {
    if (!file.endsWith(".json")) continue;
    const p = JSON.parse(fs.readFileSync(path.join(personasDir, file), "utf8"));
    if (!p.id || !p.domain) throw new Error("persona without id/domain: " + file);
    pool.push(p);
    byId[p.id] = p;
  }
  if (pool.length === 0) throw new Error("no personas in: " + personasDir);
  return { pool, byId };
}

// ─── Masking helpers (Phase B: the alias is all any client may see) ───
// The real model name (modelReal / models.name / api_model) must never
// leave the server — H1 + H2 + M5 are three faces of that one rule.
// The alias lives in the persona (modelId); the real name in modelReal.
function agentAlias(agentId) {
  const p = state.personas && state.personas[agentId];
  return p && p.modelId ? p.modelId : null;
}
function modelAlias(realName) {
  if (!realName) return null;
  // DB agents are the runtime truth: an admin-edited model must still be
  // listable by its alias. The persona files are seed data and their
  // modelReal goes stale, which left /v1/models empty.
  try {
    const row = state.db.prepare(
      "SELECT alias FROM agents WHERE model = ? AND enabled = 1 AND alias IS NOT NULL ORDER BY priority ASC LIMIT 1",
    ).get(realName);
    if (row && row.alias) return row.alias;
  } catch (_) { /* DB not ready — fall back to the persona map */ }
  for (const p of Object.values(state.personas || {})) {
    if (p && p.modelReal === realName && p.modelId) return p.modelId;
  }
  return null;
}
// Phase Y (#20): recompute the served-model list from the DB after a
// provider admin mutation (save/sync/delete/test-persist), so a saved
// provider can serve chat without a restart. The set is what chat can
// actually use: models rows enabled=1 whose provider row is enabled=1
// — the same two gates resolveAgentModel/callModel apply per call.
function refreshServed() {
  if (!state.db) return [];
  const rows = state.db.prepare(
    "SELECT DISTINCT m.name AS name FROM models m " +
    "JOIN providers p ON p.id = m.provider " +
    "WHERE m.enabled = 1 AND p.enabled = 1 AND (m.type = 'chat' OR m.type IS NULL) ORDER BY m.priority ASC, m.name ASC",
  ).all();
  state.served = rows.map((r) => r.name);
  return state.served;
}
function syncAgentMap() {
  if (!state.db) return null;
  try {
    return syncAgentProviders(state.db);
  } catch (_) {
    return null;
  }
}
// The distinct aliases for the served models, in served order. A served
// model with no alias is not listable (fail-closed: it is not requestable
// by alias, so listing it would only leak the real name).
function servedAliases() {
  const seen = new Set();
  const out = [];
  for (const name of state.served || []) {
    const alias = modelAlias(name);
    if (alias && !seen.has(alias)) { seen.add(alias); out.push(alias); }
  }
  return out;
}
// Public agent shape: the persona (system-prompt text) is large and
// server-side, so it is stripped from /api/agents. Admins get the full
// rows from /api/admin/agents-status. The model is the ALIAS, never the
// real name (gap: H2) — when no alias exists the field is omitted.
function stripAgent(a) {
  const alias = agentAlias(a.id);
  const out = {
    id: a.id, name: a.name, role: a.role,
    // techAgent card fields: identity is cosmetic, so it ships publicly.
    avatar: a.avatar || "", color: a.color || "",
    voiceType: a.voiceType || "", specialization: a.specialization || "",
    expertise: a.expertise, priority: a.priority, source: a.source,
  };
  if (alias) out.model = alias;
  return out;
}

// Phase AP (audit D-10): a connected MCP server entry with its URL
// scrubbed of credentials and its free-form error dropped. The URL
// keeps scheme+host+path so an admin can still identify the server;
// userinfo (https://user:TOKEN@host/...) and internal error text can
// never leave on this route, even to an admin.
function stripMcpServer(s) {
  const out = {
    name: s.name,
    transport: s.transport,
    status: s.status,
    tools: s.tools,
    lastSeen: s.lastSeen,
  };
  if (typeof s.url === "string" && s.url) {
    const scrubbed = urlGuard.scrubRemoteUrl(s.url);
    if (scrubbed) out.url = scrubbed;
  }
  return out;
}

// A provider error is provider-controlled text (it can hold a model name,
// a URL or a path), so it is never sent to a client. Only our own fixed
// codes are public; anything else becomes "provider-failed" (gap: M1).
// The raw error stays server-side (health ledger + boot log).
const SAFE_REASONS = new Set([
  "call-budget-exceeded", "model-not-found", "model-not-in-db",
  "model-not-served", "unknown-agent", "agent-disabled",
  "no-healthy-provider", "empty-agent-answer", "provider-failed",
  // Phase AS: the media gate's refusal is a client error, not a leak.
  "media-not-supported",
]);
function publicReason(reason) {
  return SAFE_REASONS.has(reason) ? reason : "provider-failed";
}

// Public session shape (gap: H4): a session belongs to one client, but
// /api/sessions lists every client's sessions, so nothing identifying may
// leave — no IP, no metadata (working dir, user agent, device, OS,
// editor version). The allowlist keeps only what a client needs to see.
function stripSession(s) {
  if (!s || typeof s !== "object") return s;
  return {
    id: s.id, conversation_id: s.conversation_id, client_id: s.client_id,
    editor: s.editor, model: s.model, provider: s.provider,
    messages: s.messages, status: s.status,
    created_at: s.created_at, expires_at: s.expires_at,
  };
}

// The real model names the gateway serves (models table, enabled only),
// for the leak check + strip. A model answer is never sent verbatim:
// a real name in it is a leak (gap: M5).
function realModelNames() {
  try {
    const rows = state.db
      .prepare("SELECT name, api_model FROM models WHERE enabled = 1")
      .all();
    const seen = new Set();
    const out = [];
    for (const r of rows) {
      for (const n of [r.name, r.api_model]) {
        if (n && !seen.has(n)) { seen.add(n); out.push(n); }
      }
    }
    return out;
  } catch (_) {
    return (state.served || []).slice();
  }
}
// Real name -> alias (or "[model]" when no alias is known), for the strip.
function realToAliasMap() {
  const map = {};
  for (const real of realModelNames()) map[real] = modelAlias(real) || "[model]";
  return map;
}
// Strip the real model names from a model answer before it leaves the
// server. A leak found here is logged server-side (so we know the model
// said it) but never reaches the client.
function sanitizeAnswer(text) {
  const map = realToAliasMap();
  const found = checkLeak(text, Object.keys(map));
  if (!found.ok) {
    console.warn("[LEAK] model answer named a real model: " + found.leaked.join(", "));
  }
  return stripRealNames(text, map);
}

// Phase Q: record one model call in the usage tables (model/agent/provider
// stats + the request log). Usage tracking must never break a chat call, so
// a DB error here is swallowed (logged, not thrown). ctx is {route, userId}
// from the route handler (or undefined for internal calls).
function recordModelCall(agentId, model, provider, usage, ok, ms, ctx) {
  if (!state.usage) return;
  try {
    state.usage.trackModelUsage(model, {
      promptTokens: usage && usage.prompt_tokens,
      completionTokens: usage && usage.completion_tokens,
      ok,
    });
    state.usage.trackAgentUsage(agentId, { ok });
    state.usage.trackProviderUsage(provider, { ok });
    if (ctx && ctx.route) {
      state.usage.recordRequestLog({
        route: ctx.route,
        agentId,
        model,
        provider,
        status: ok ? "ok" : "error",
        ms,
        userId: ctx.userId || "",
      });
    }
  } catch (e) {
    console.warn("[USAGE] record failed: " + (e && e.message ? e.message : String(e)));
  }
}

// A config value is a secret when its key says so — never returned.
function redactSecret(key, value) {
  if (/KEY|TOKEN|SECRET|PASSWORD/i.test(String(key))) return "***";
  return value;
}

// Resolve a project slug to its working directory (Phase E manager).
// Returns the dir string, or null when the slug is missing/unknown.
async function resolveProjectDir(slug) {
  if (!slug || typeof slug !== "string") return null;
  try {
    const resolved = await state.workingDir.resolveProject(slug);
    return resolved.workingDir;
  } catch (_) {
    return null;
  }
}

// Load the merged agent list (DB + agent files). Returns { agents } or
// { error } — both /api/agents routes share this instead of duplicating
// the try/catch.
function loadAgentsSafe() {
  try {
    return { agents: loadAgents({ db: state.db, fileAgents: loadAgentFiles }) };
  } catch (e) {
    return { error: e && e.message ? e.message : String(e) };
  }
}

// Phase AP (DB-first, audit D-01): the persona comes from the DB row
// first (modules/agents.js resolveAgent); agent/*.js is only the
// fallback when no DB row exists. The old code required the agent file
// and never read the DB, so an admin-edited persona never reached a
// chat call. A disabled agent throws AgentError (ZC_AGENT_DISABLED) —
// resolveAgentModel turns that into a refusal before any provider call.
function loadAgentPrompt(agentId) {
  const resolved = resolveAgent(agentId, { db: state.db });
  return resolved.persona;
}

// Phase R: resolve the context for a chat/mission call — which project's
// SSOT/syllabus/agent memory to load. The client passes `project` (a slug)
// in the body, or set a working dir earlier (POST /api/set-working-dir,
// which stores it on the user's session). No project: null (the system
// prompt is just the persona, as before).
async function resolveContextCtx(body, user) {
  if (!state.contextPack) return null;
  const userId = user && user.id ? user.id : "";
  let projectDir = null;
  let sessionId = "";
  let slug = "";
  if (body && typeof body.project === "string" && body.project) {
    slug = body.project;
    projectDir = await resolveProjectDir(slug);
  }
  if (!projectDir && userId && state.sessions) {
    // The user's most recent session with a working dir.
    const mine = state.sessions.readSessions()
      .filter((s) => s.client_id === userId && s.metadata && typeof s.metadata.working_dir === "string" && s.metadata.working_dir)
      .sort((a, b) => String(b.created_at || "") > String(a.created_at || "") ? 1 : -1);
    if (mine.length) {
      projectDir = mine[0].metadata.working_dir;
      sessionId = mine[0].id || "";
      slug = slug || path.basename(projectDir);
    }
  }
  if (!projectDir) return null;
  if (!sessionId) sessionId = (userId || "anonymous") + ":" + (slug || "default");
  return { projectDir, sessionId, slug };
}

// Phase U: the working dir bound to one WebSocket connection (the #132
// lesson — never a global working dir). The upgrade query `?project=<slug>`
// first, else the authed user's latest registry session with a working
// dir, else null (only get_working_dir needs it; chat runs without one).
async function resolveWsWorkingDir(user, slug) {
  if (slug) {
    const dir = await resolveProjectDir(slug);
    if (dir) return dir;
  }
  const userId = user && user.id ? user.id : "";
  if (userId && state.sessions) {
    const mine = state.sessions.readSessions()
      .filter((s) => s.client_id === userId && s.metadata && typeof s.metadata.working_dir === "string" && s.metadata.working_dir)
      .sort((a, b) => String(b.created_at || "") > String(a.created_at || "") ? 1 : -1);
    if (mine.length) return mine[0].metadata.working_dir;
  }
  return null;
}

// Phase R: the system prompt for a provider call — the persona, plus the
// context pack (SSOT + syllabus + agent memory) when a project is set.
// opts.systemPrompt === null still means "the caller built the messages".
function buildSystemPrompt(agentId, opts) {
  if (opts && opts.systemPrompt !== undefined) return opts.systemPrompt;
  // Phase AR (review F16): the chat prompt carried no identity — the
  // persona JSONs never mention ZombieCoder/Mission Barisal, so the
  // model did not know who it is. The identity block (from
  // identity.json, never hardcoded) is prepended to the persona and
  // counts inside the persona reserve below, so the budget still
  // holds. The block goes to the model, not to clients — response
  // headers stay free of the owner's name (D-07 decision).
  let identityText = "";
  try {
    const b = identityPromptBlock();
    if (b && b.name) {
      identityText = "Identity: " + b.name + " — " + (b.tagline || b.product || "") +
        ". Owner: " + (b.owner || "") + (b.organization ? " (" + b.organization + ")" : "") +
        (b.location ? ", " + b.location : "") + ". Anchor: " + (b.anchor || "") + ".";
    }
  } catch (_) { identityText = ""; }
  const persona = (identityText ? identityText + "\n\n" : "") + loadAgentPrompt(agentId);
  if (!opts || !opts.context || !opts.context.projectDir || !state.contextPack) return persona;
  // Phase T: the context budgets are runtime knobs (context_budget_*).
  // A config read failure never breaks the call — defaults stand.
  let runtime = null;
  try { runtime = getRuntimeConfig(state.db); } catch (_) { runtime = null; }
  // Phase AR (review F17, audit D-22): the pack used to be trimmed to the
  // total budget and the persona appended AFTER it, so persona + pack
  // exceeded the budget and the memory tail was the part cut. The persona
  // now reserves its own space first: the pack is trimmed to what is left
  // of the total after the persona (plus the separator), so the whole
  // system prompt stays within budget. Lengths are chars throughout —
  // injectContext trims on text.length, so the reserve is counted the
  // same way. A persona that already fills the budget leaves no pack.
  const totalBudget = runtime && Number.isFinite(runtime.context_budget_total) ? runtime.context_budget_total : 6000;
  const packBudget = Math.max(0, totalBudget - persona.length - 2);
  if (packBudget <= 0) return persona;
  // Phase AR (review F17, audit D-22, second half): the three layer
  // budgets sum to the total (2500+2500+1000=6000), so with any persona
  // at all they cannot all fit — injectContext's final slice cut the
  // memory tail. The layer budgets are scaled down proportionally to
  // what the pack budget holds (less a reserve for the layer headers,
  // footers and separators), so every layer survives, smaller, instead
  // of the last one being cut. A budget of 0 stays 0 (layer OFF, D-21).
  // Defaults come from MUTABLE_RUNTIME_KEYS, the same source as the
  // runtime config — never hardcoded here.
  const layerBudget = (key) => {
    if (runtime && Number.isFinite(runtime[key])) return runtime[key];
    const spec = MUTABLE_RUNTIME_KEYS[key];
    return spec && Number.isFinite(spec.default) ? spec.default : 0;
  };
  const ssotB = layerBudget("context_budget_ssot");
  const syllabusB = layerBudget("context_budget_syllabus");
  const memoryB = layerBudget("context_budget_memory");
  const layerSum = ssotB + syllabusB + memoryB;
  const PACK_OVERHEAD = 160; // layer headers/footers + "\n\n" separators
  let scaledSsot = ssotB;
  let scaledSyllabus = syllabusB;
  let scaledMemory = memoryB;
  if (layerSum > Math.max(0, packBudget - PACK_OVERHEAD)) {
    const avail = Math.max(0, packBudget - PACK_OVERHEAD);
    const scale = layerSum > 0 ? avail / layerSum : 0;
    scaledSsot = Math.floor(ssotB * scale);
    scaledSyllabus = Math.floor(syllabusB * scale);
    scaledMemory = Math.floor(memoryB * scale);
  }
  const pack = state.contextPack.injectContext({
    agentId,
    projectDir: opts.context.projectDir,
    sessionId: opts.context.sessionId || "",
    budget: packBudget,
    ssotBudget: scaledSsot,
    syllabusBudget: scaledSyllabus,
    memoryBudget: scaledMemory,
  });
  if (!pack.text) return persona;
  return persona + "\n\n" + pack.text;
}

// Phase R: save what an agent said in this session, so the next call in
// the same session can load it (layer 3 of the context pack). Never breaks
// the call (a DB error is logged, not thrown).
function saveAgentTurn(agentId, contextCtx, input, answer) {
  if (!state.contextPack || !contextCtx || !contextCtx.projectDir || !contextCtx.sessionId) return;
  if (typeof agentId !== "string" || !agentId) return;
  try {
    // Phase T: the memory cap is a runtime knob (agent_memory_max_entries).
    let maxEntries;
    try { maxEntries = getRuntimeValue(state.db, "agent_memory_max_entries"); } catch (_) { maxEntries = undefined; }
    state.contextPack.saveAgentMemory(agentId, contextCtx.sessionId, {
      input,
      answer,
      projectDir: contextCtx.projectDir,
    }, maxEntries === undefined ? undefined : { maxEntries });
  } catch (e) {
    console.warn("[CONTEXT] save agent memory failed: " + (e && e.message ? e.message : String(e)));
  }
}

function chatToolExecutor() {
  const local = (call, ctx) => createBuiltinExecutor({ workingDir: APP_ROOT }).execute(call, ctx);
  return async (call, ctx) => {
    const result = await local(call, ctx);
    if (!result || result.reason !== "unknown-tool") return result;
    const reply = await runExternalTool(call.name, call.args);
    if (process.env.ZC_DEBUG_TOOLS === "1") console.log("[DBG-EXEC] " + call.name + " -> " + JSON.stringify(reply).slice(0, 200));
    return reply.error ? { ok: false, reason: "tool-failed" } : { ok: true, result: reply.content };
  };
}

async function runExternalTool(fullName, args) {
  const registry = state.mcpRegistry;
  if (!registry) return { error: "unknown-tool" };
  let hit;
  try {
    hit = registry.getAllTools().find((t) => t.fullName === fullName);
  } catch (_) {
    hit = null;
  }
  if (!hit) return { error: "unknown-tool" };
  try {
    const reply = await registry.call(hit.serverName, hit.name, args && typeof args === "object" ? args : {});
    if (reply && Array.isArray(reply.content)) return { content: reply.content };
    return { error: "tool-failed" };
  } catch (_) {
    return { error: "tool-failed" };
  }
}

function offeredMcpTools(allowedNames) {
  let list;
  try {
    list = state.mcpRegistry ? state.mcpRegistry.getAllTools() : [];
  } catch (_) {
    return [];
  }
  const out = [];
  for (const tool of list || []) {
    const name = typeof tool === "string" ? tool : tool && tool.fullName;
    if (!name || (allowedNames && !allowedNames.includes(name))) continue;
    if (state.usage && !state.usage.isToolEnabled(name)) continue;
    const schema = tool.inputSchema && typeof tool.inputSchema === "object" ? tool.inputSchema : null;
    const properties = schema && schema.properties && typeof schema.properties === "object" ? schema.properties : {};
    const params = {};
    for (const key of Object.keys(properties)) {
      params[key] = properties[key] && properties[key].type ? properties[key].type : "string";
    }
    out.push({
      name,
      description: String(tool.description || "External MCP tool " + name).slice(0, 300),
      required: Array.isArray(schema && schema.required) ? schema.required.filter((k) => typeof k === "string") : [],
      params,
    });
  }
  return out;
}

function resolveAgentModel(agentId, modelOverride) {
  // Phase AP (DB-first, audit D-02): the model comes from the DB row
  // first (modules/agents.js resolveAgent: DB model, else agent file,
  // else AGENT_MODEL env, else null). The old code read
  // state.personas[agentId].modelReal — the persona JSON — so an
  // admin-edited model never reached a chat call.
  // Phase AS: modelOverride is a client-asked model (already resolved
  // alias -> real name and checked served by resolveClientModel). It
  // replaces the agent's model for this call only — and ZC_MODEL must
  // NOT rescue it: a client-asked model that is not served fails
  // directly instead of silently running another model.
  let resolved;
  try {
    resolved = resolveAgent(agentId, { db: state.db });
  } catch (e) {
    if (e && e.code === "ZC_AGENT_DISABLED") {
      return { ok: false, reason: "agent-disabled", agentId };
    }
    return { ok: false, reason: "unknown-agent", agentId };
  }
  const settled = resolveModel({
    served: state.served,
    preferred: modelOverride || resolved.model || null,
    envModel: modelOverride ? null : process.env.ZC_MODEL,
  });
  if (!settled.ok) {
    return { ok: false, reason: "model-not-found", agentId, model: resolved.model || null };
  }
  const row = state.db
    .prepare("SELECT name, api_model, type FROM models WHERE name = ? AND enabled = 1")
    .get(settled.model);
  if (!row) return { ok: false, reason: "model-not-in-db", agentId, model: settled.model };
  // Schema capability gate: a non-chat model (TTS, image, lyria,
  // transcribe, embedding) never answers a chat completion, even when an
  // admin maps an agent to it. Fail with a named reason, not a provider
  // error after a doomed call.
  if (row.type && row.type !== "chat") {
    return { ok: false, reason: "model-not-chat", agentId, model: row.name };
  }
  // The provider is picked per attempt by callModel (provider-health fallback),
  // not here: several providers can serve the same model name.
  return { ok: true, agentId, model: row.name, apiModel: row.api_model || row.name };
}

// One provider attempt (a single HTTP call). Returns the thin shape
// {ok, answer, tool_calls, provider, model, rate_limited} or
// {ok:false, error, rate_limited}. A response with tool_calls and empty
// content is valid — the tool loop (tool-loop) runs it.
async function callProviderOnce(agentId, resolved, candidate, messages, tools, opts) {
  const config = configForId(candidate.provider);
  // opts.systemPrompt === null means "the caller built the messages
  // (system prompt included)" — do not prepend the agent persona
  // (Phase P: the web interpreter builds its own system prompt).
  // Phase R: otherwise the persona + the context pack (when a project is set).
  const systemPrompt = buildSystemPrompt(agentId, opts);
  const outMessages = systemPrompt === null
    ? messages
    : [{ role: "system", content: systemPrompt }, ...messages];
  // Phase AS: the token estimate for the messages actually sent
  // (system prompt included). Used only when the provider reports no
  // usage — the loop keeps the last round's estimate, never a sum.
  const promptEstimate = estimateMessages(outMessages);
  let res;
  try {
    res = await chat({
      config,
      model: resolved.model,
      apiModel: candidate.apiModel || resolved.apiModel,
      messages: outMessages,
      tools: tools && tools.length ? tools : undefined,
      // The dispatcher tool is our own controlled schema, and the live
      // gate (2026-11-30) proved the served model returns tool_calls.
      // The DB supports_tools column is still NULL (unknown) for these
      // models, so the capability is passed explicitly here; recording
      // it from evidence per model is a follow-up (see PHASE-L doc).
      capabilities: tools && tools.length ? { tools: true } : undefined,
      // Phase AS: client sampling reaches the provider (temperature /
      // top_p / max_tokens were validated in validateOpenaiParams and
      // ignored here before — the provider never saw them).
      temperature: opts && opts.sampling ? opts.sampling.temperature : undefined,
      top_p: opts && opts.sampling ? opts.sampling.top_p : undefined,
      max_tokens: opts && opts.sampling ? opts.sampling.max_tokens : undefined,
      // Phase AX: the client's end-user label (validated in
      // validateOpenaiParams) reaches the provider — the adapter
      // already sends body.user when present; api.js never passed it.
      user: opts && opts.user ? String(opts.user).slice(0, 256) : undefined,
    });
  } catch (e) {
    return { ok: false, error: e && e.message ? e.message : String(e), rate_limited: false };
  }
  if (!res || !res.ok) {
    return {
      ok: false,
      error: (res && res.error) || "provider-failed",
      rate_limited: !!(res && res.rate_limited),
    };
  }
  const text = typeof res.content === "string" ? res.content : "";
  const toolCalls = Array.isArray(res.tool_calls) ? res.tool_calls : null;
  if (!text.trim() && !toolCalls) {
    return { ok: false, error: "empty-agent-answer", rate_limited: false };
  }
  return {
    ok: true,
    answer: text,
    tool_calls: toolCalls,
    provider: candidate.provider,
    model: resolved.model,
    usage: res.usage || null,
    promptEstimate,
    rate_limited: !!(res && res.rate_limited),
  };
}

// One agent call, with provider fallback (provider-health). Tries every provider
// that serves the resolved model, in priority order, skipping unhealthy
// and rate-limited ones; a failure marks the provider down and moves on.
// Counts against the caller's budget, fails closed on every missing
// piece (no model, no provider row, no config, empty answer).
async function callModel(agentId, messages, counter, tools, opts) {
  // Phase AQ (D-15): the per-call byte cap is enforced here, the one
  // place every provider call passes through — chat, mission, stream,
  // WS. System messages stay; the oldest turns are dropped until the
  // budget fits; the newest turn is never dropped.
  const trimmed = trimMessages(messages);
  if (trimmed.dropped > 0) {
    console.warn("[BUDGET] callModel trimmed " + trimmed.dropped + " message(s): " + trimmed.bytes + " bytes over SESSION_MAX_BYTES=" + trimmed.limit);
  }
  messages = trimmed.messages;
  if (counter.callsUsed >= counter.maxCalls) {
    return { ok: false, reason: "call-budget-exceeded", callsUsed: counter.callsUsed };
  }
  const resolved = resolveAgentModel(agentId, opts && opts.modelOverride);
  if (!resolved.ok) return { ...resolved, callsUsed: counter.callsUsed };
  const rows = state.db
    .prepare(
      "SELECT provider, name, api_model, priority FROM models WHERE name = ? AND enabled = 1"
    )
    .all(resolved.model);
  // Phase AT media gate, Phase AY fallback: when the request
  // carries image/audio parts, providers whose model is mapped to
  // the "image" service serve it with the parts intact. With no
  // mapped candidate the turn still completes — media parts become
  // honest text placeholders, never a silent strip, never a 400.
  let candidates = resolveAllProviders(rows);
  // Default provider first (providers.is_default, else env
  // DEFAULT_PROVIDER): the same model served by several providers is
  // tried on the default one first, and the priority order below stays
  // the fallback, so an unset default changes nothing.
  candidates = orderDefaultFirst(
    candidates,
    resolveDefaultProviderId({ db: state.db, env: process.env }),
  );
  if (opts && opts.mediaRequired) {
    const mapped = candidates.filter((c) => isModelMapped(state.db, "image", c.provider, resolved.model));
    if (mapped.length > 0) {
      candidates = mapped;
    } else if (candidates.length > 0) {
      // Phase AY: no image mapping — complete anyway, honestly. The
      // media parts become text placeholders (mediaPlaceholderMessages)
      // so the model answers about what it cannot see instead of the
      // gateway refusing the whole turn.
      messages = mediaPlaceholderMessages(messages);
    }
  }
  if (candidates.length === 0) {
    return { ok: false, reason: "model-not-served", agentId, callsUsed: counter.callsUsed };
  }
  const started = Date.now();
  const tried = new Set();
  let lastError = "no-healthy-provider";
  while (counter.callsUsed < counter.maxCalls) {
    const cand = state.health.findNextProvider(candidates, tried);
    if (!cand) break;
    tried.add(cand.provider);
    counter.callsUsed += 1;
    const one = await callProviderOnce(agentId, resolved, cand, messages, tools, opts);
    if (one.ok) {
      state.health.markSuccess(cand.provider);
      // Phase Q: record the call (model/agent/provider stats + request log).
      recordModelCall(agentId, resolved.model, cand.provider, one.usage, true, Date.now() - started, opts && opts.usage);
      return {
        ok: true,
        answer: one.answer,
        tool_calls: one.tool_calls,
        provider: cand.provider,
        model: resolved.model,
        usage: one.usage || null,
        promptEstimate: one.promptEstimate || null,
        callsUsed: counter.callsUsed,
      };
    }
    lastError = one.error;
    state.health.markFailure(cand.provider, one.error);
    if (one.rate_limited) state.health.setRateLimited(cand.provider, 60000);
  }
  // Phase Q: record the failure too (the model/agent/provider were tried).
  recordModelCall(agentId, resolved.model, Array.from(tried)[0] || "", null, false, Date.now() - started, opts && opts.usage);
  return {
    ok: false,
    reason: publicReason(lastError),
    agentId,
    callsUsed: counter.callsUsed,
    tried: Array.from(tried),
  };
}

// One provider attempt, streaming (Phase P). Like callProviderOnce, but the
// provider's tokens are forwarded to onToken as they arrive. Returns the
// same thin shape, plus tokensSent (whether any token reached the client).
async function callProviderStreamOnce(agentId, resolved, candidate, messages, tools, onToken, opts) {
  const config = configForId(candidate.provider);
  // Same systemPrompt rule as callProviderOnce (Phase P): null means the
  // caller built the messages (web interpreter); otherwise the persona
  // + the context pack (Phase R, when a project is set).
  const systemPrompt = buildSystemPrompt(agentId, opts);
  const outMessages = systemPrompt === null
    ? messages
    : [{ role: "system", content: systemPrompt }, ...messages];
  // Phase AS: the token estimate for the messages actually sent (see
  // callProviderOnce — the loop keeps the last round's estimate).
  const promptEstimate = estimateMessages(outMessages);
  let tokensSent = false;
  // Holdback for the leak strip (Step 3, M5): a real model name can span
  // tokens, so the last HOLD chars are never sent until the stream ends
  // (then the final strip runs). Without this, a name split across two
  // tokens would leak mid-stream. HOLD must exceed the longest real name.
  const HOLD = 80;
  let held = "";
  const map = realToAliasMap();
  const emit = (text) => {
    held += text;
    const cleaned = stripRealNames(held, map);
    const send = cleaned.slice(0, Math.max(0, cleaned.length - HOLD));
    held = cleaned.slice(Math.max(0, cleaned.length - HOLD));
    if (send) { tokensSent = true; onToken(send); }
  };
  const flush = () => {
    const cleaned = stripRealNames(held, map);
    if (cleaned) { tokensSent = true; onToken(cleaned); }
    held = "";
  };
  let res;
  try {
    res = await chatStream({
      config,
      model: resolved.model,
      apiModel: candidate.apiModel || resolved.apiModel,
      messages: outMessages,
      tools: tools && tools.length ? tools : undefined,
      capabilities: tools && tools.length ? { tools: true } : undefined,
      // Phase AS: client sampling reaches the provider (same fix as
      // callProviderOnce — temperature/top_p/max_tokens were validated
      // and then never sent on this path either).
      temperature: opts && opts.sampling ? opts.sampling.temperature : undefined,
      top_p: opts && opts.sampling ? opts.sampling.top_p : undefined,
      max_tokens: opts && opts.sampling ? opts.sampling.max_tokens : undefined,
      // Phase AX: the client's end-user label (see callProviderOnce).
      user: opts && opts.user ? String(opts.user).slice(0, 256) : undefined,
    }, (chunk) => {
      const delta = chunk && chunk.choices && chunk.choices[0] && chunk.choices[0].delta;
      if (delta && typeof delta.content === "string" && delta.content) emit(delta.content);
      // Tool calls are not streamed as tokens (the loop runs them
      // server-side); they arrive in the terminal result.
    });
  } catch (e) {
    return { ok: false, error: e && e.message ? e.message : String(e), rate_limited: false, tokensSent };
  }
  if (!res || !res.ok) {
    return {
      ok: false,
      error: (res && res.error) || "provider-failed",
      rate_limited: !!(res && res.rate_limited),
      tokensSent,
    };
  }
  const text = typeof res.content === "string" ? res.content : "";
  const toolCalls = Array.isArray(res.tool_calls) ? res.tool_calls : null;
  if (!text.trim() && !toolCalls) {
    return { ok: false, error: "empty-agent-answer", rate_limited: false, tokensSent };
  }
  // The full answer is the accumulated content (sanitized); the streamed
  // tokens were the same text (held back + flushed). Flush the holdback.
  flush();
  return {
    ok: true,
    answer: stripRealNames(text, map),
    tool_calls: toolCalls,
    provider: candidate.provider,
    model: resolved.model,
    usage: res.usage || null,
    promptEstimate,
    rate_limited: !!(res && res.rate_limited),
    tokensSent,
  };
}

// One agent call, streaming (Phase P). Like callModel, but the provider's
// tokens reach onToken as they arrive. Fallback only happens BEFORE any
// token is sent — once tokens flow, a failure ends the stream (the client
// already saw the tokens, so a second provider's tokens would mix in).
async function callModelStream(agentId, messages, counter, tools, onToken, opts) {
  // Phase AQ (D-15): same byte cap as callModel — the streaming path
  // is a provider call too, and it used to skip the cap entirely.
  const trimmed = trimMessages(messages);
  if (trimmed.dropped > 0) {
    console.warn("[BUDGET] callModelStream trimmed " + trimmed.dropped + " message(s): " + trimmed.bytes + " bytes over SESSION_MAX_BYTES=" + trimmed.limit);
  }
  messages = trimmed.messages;
  if (counter.callsUsed >= counter.maxCalls) {
    return { ok: false, reason: "call-budget-exceeded", callsUsed: counter.callsUsed };
  }
  const resolved = resolveAgentModel(agentId, opts && opts.modelOverride);
  if (!resolved.ok) return { ...resolved, callsUsed: counter.callsUsed };
  const rows = state.db
    .prepare(
      "SELECT provider, name, api_model, priority FROM models WHERE name = ? AND enabled = 1"
    )
    .all(resolved.model);
  // Phase AT/AY: the same media gate + honest fallback as callModel.
  let candidates = resolveAllProviders(rows);
  // Same default-provider-first rule as callModel — the stream path
  // must not pick a different provider for the same model.
  candidates = orderDefaultFirst(
    candidates,
    resolveDefaultProviderId({ db: state.db, env: process.env }),
  );
  if (opts && opts.mediaRequired) {
    const mapped = candidates.filter((c) => isModelMapped(state.db, "image", c.provider, resolved.model));
    if (mapped.length > 0) {
      candidates = mapped;
    } else if (candidates.length > 0) {
      // Phase AY: no image mapping — complete anyway, honestly. The
      // media parts become text placeholders (mediaPlaceholderMessages)
      // so the model answers about what it cannot see instead of the
      // gateway refusing the whole turn.
      messages = mediaPlaceholderMessages(messages);
    }
  }
  if (candidates.length === 0) {
    return { ok: false, reason: "model-not-served", agentId, callsUsed: counter.callsUsed };
  }
  const started = Date.now();
  const tried = new Set();
  let lastError = "no-healthy-provider";
  while (counter.callsUsed < counter.maxCalls) {
    const cand = state.health.findNextProvider(candidates, tried);
    if (!cand) break;
    tried.add(cand.provider);
    // The raw SSE tap needs the provider before the first token: the
    // client-visible alias does not say which upstream produced the frame.
    if (opts && typeof opts.onProvider === "function") {
      try { opts.onProvider(cand.provider, resolved.model); } catch (_) {}
    }
    counter.callsUsed += 1;
    const one = await callProviderStreamOnce(agentId, resolved, cand, messages, tools, onToken, opts);
    if (one.ok) {
      state.health.markSuccess(cand.provider);
      // Phase Q: record the call (model/agent/provider stats + request log).
      recordModelCall(agentId, resolved.model, cand.provider, one.usage, true, Date.now() - started, opts && opts.usage);
      return {
        ok: true,
        answer: one.answer,
        tool_calls: one.tool_calls,
        provider: cand.provider,
        model: resolved.model,
        usage: one.usage || null,
        promptEstimate: one.promptEstimate || null,
        callsUsed: counter.callsUsed,
      };
    }
    if (one.tokensSent) {
      // Phase Q: tokens already flowed, so this is a partial success for
      // usage (the provider did work) even though the stream errored.
      recordModelCall(agentId, resolved.model, cand.provider, one.usage, false, Date.now() - started, opts && opts.usage);
      return {
        ok: false,
        reason: publicReason(one.error),
        agentId,
        callsUsed: counter.callsUsed,
        tried: Array.from(tried),
        tokensSent: true,
      };
    }
    lastError = one.error;
    state.health.markFailure(cand.provider, one.error);
    if (one.rate_limited) state.health.setRateLimited(cand.provider, 60000);
  }
  recordModelCall(agentId, resolved.model, Array.from(tried)[0] || "", null, false, Date.now() - started, opts && opts.usage);
  return {
    ok: false,
    reason: publicReason(lastError),
    agentId,
    callsUsed: counter.callsUsed,
    tried: Array.from(tried),
  };
}

function lastUserInput(messages) {
  if (!Array.isArray(messages)) return null;
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const m = messages[i];
    // Phase AS: a user message may carry multipart content (text parts
    // + image_url/input_audio parts) — the text is what routes the chat.
    if (m && m.role === "user") {
      const text = messageText(m);
      if (text.trim()) return text;
    }
  }
  return null;
}

// Phase AQ (D-14): bound a client message list before it reaches the
// model — at most MAX_HISTORY turns and MAX_HISTORY_CHARS characters,
// oldest non-system turns dropped first, the newest turn never dropped.
// keepSystem keeps system messages (the web interpreter's own: its
// generic prompt + the search context); the /v1 path drops client
// system messages — the gateway builds its own system prompt and a
// client system message must never smuggle one in.
// Phase AS: content may be a string or a parts array (OpenAI
// image_url/input_audio parts). Array content is kept, not dropped —
// the media gate (runChatLoop) decides whether the resolved model may
// receive it. A tool-role message is still dropped: the gateway runs
// tools itself per call, client-supplied tool results are not replayed.
function boundedHistory(messages, keepSystem) {
  const turns = (Array.isArray(messages) ? messages : []).filter(
    (m) => m && (typeof m.content === "string" || Array.isArray(m.content)) &&
      (m.role === "user" || m.role === "assistant" || (keepSystem && m.role === "system")),
  );
  const maxCount = sizeLimit("MAX_HISTORY");
  const maxChars = sizeLimit("MAX_HISTORY_CHARS");
  const system = turns.filter((m) => m.role === "system");
  let rest = turns.filter((m) => m.role !== "system");
  const contentChars = (c) => typeof c === "string" ? c.length : Buffer.byteLength(JSON.stringify(c), "utf8");
  const chars = (list) => list.reduce((n, m) => n + contentChars(m.content), 0);
  while (rest.length > 1 && (system.length + rest.length > maxCount || chars(system.concat(rest)) > maxChars)) {
    rest.shift();
  }
  return system.concat(rest);
}

// Phase AQ (D-18): the input checks runChatLoop does, as one helper so
// the SSE path can run them BEFORE sending headers. A bad input gets a
// JSON 400 on both paths — never a 200 followed by an error event.
function validateChatInput(body) {
  const messages = Array.isArray(body.messages) ? body.messages : null;
  if (!messages) return { ok: false, status: 400, error: "messages must be an array" };
  const input = lastUserInput(messages);
  if (!input) return { ok: false, status: 400, error: "no user message" };
  const route = routeSingle(input, state.pool, { agentId: body.agentId });
  if (!route.ok) return { ok: false, status: 400, error: route.reason, agentId: route.agentId };
  return { ok: true, input, route };
}

// ─── Phase AS: OpenAI-compatible completion surface ───────────────────
// The /v1 surface was partial: no usage/created, temperature/top_p/
// max_tokens ignored, the client model ignored, a gateway error shape,
// no tool_calls in the message, multipart content dropped, and no
// /v1/completions, /v1/embeddings or /v1/audio/* at all. These helpers
// own the OpenAI side of that surface; the provider layer owns the
// wire (provider/index.js + the adapters).

// Sampling bounds come from lib/env.js DEFAULTS (CHAT_*_MAX) — never a
// literal here. A value outside the bound is a 400, never a silent clamp.
function samplingBound(key) {
  const raw = process.env[key] !== undefined ? process.env[key] : DEFAULTS[key];
  const n = Number(raw);
  return Number.isFinite(n) ? n : null;
}

function openaiErrorBody(code, message, type, param) {
  return {
    error: {
      message: String(message || code || "error"),
      type: type || "invalid_request_error",
      param: param === undefined ? null : param,
      code: code || "invalid_request",
    },
  };
}

function sendOpenaiError(res, status, code, message, type, param) {
  sendJson(res, status, openaiErrorBody(code, message, type, param));
}

// The alias a client asked for -> the real model name, or null. The
// alias lives in the persona (modelId); the scan is the inverse of
// modelAlias(). A client must never pass a real name: it is not an
// alias, so it resolves to nothing (fail-closed, never a leak-confirm).
function aliasToReal(alias) {
  if (typeof alias !== "string" || !alias) return null;
  // Mirror of modelAlias: the DB agent row is authoritative, so a model
  // an admin assigned in the DB resolves even when the persona seed file
  // still names the old model.
  try {
    const row = state.db.prepare(
      "SELECT model FROM agents WHERE alias = ? AND enabled = 1 AND model IS NOT NULL",
    ).get(alias);
    if (row && row.model) return row.model;
  } catch (_) { /* DB not ready — fall back to the persona map */ }
  for (const p of Object.values(state.personas || {})) {
    if (p && p.modelId === alias && p.modelReal) return p.modelReal;
  }
  return null;
}

// Validate the client's `model` field: alias -> real name -> served.
// Absent means "the routed agent's model". Unknown or unserved means
// 404 model_not_found — never a silent substitution (the hard rule:
// model resolution fails directly, it never falls back to another model).
function resolveClientModel(body) {
  const asked = body && typeof body.model === "string" ? body.model.trim() : "";
  if (!asked) return { ok: true, real: null, alias: null };
  const real = aliasToReal(asked);
  if (!real) return { ok: false, status: 404, code: "model_not_found", message: "unknown model: " + asked, param: "model" };
  if (!(state.served || []).includes(real)) {
    return { ok: false, status: 404, code: "model_not_found", message: "model not served: " + asked, param: "model" };
  }
  return { ok: true, real, alias: asked };
}

// Client sampling: temperature 0..max, top_p (0..max], max_tokens
// 1..max. A missing field means "provider default" (undefined, not a
// zero). A non-number, NaN, or out-of-range value is a 400.
function validateSampling(body) {
  const tempMax = samplingBound("CHAT_TEMPERATURE_MAX");
  const topPMax = samplingBound("CHAT_TOP_P_MAX");
  const maxTokMax = samplingBound("CHAT_MAX_TOKENS_MAX");
  const out = {};
  const num = (key, value) => {
    if (value === undefined || value === null) return { ok: true };
    const n = typeof value === "number" ? value : Number(value);
    if (!Number.isFinite(n)) return { ok: false, code: "invalid_request_error", message: key + " must be a number", param: key };
    return { ok: true, value: n };
  };
  const t = num("temperature", body.temperature);
  if (!t.ok) return t;
  if (t.value !== undefined && (t.value < 0 || (tempMax !== null && t.value > tempMax))) {
    return { ok: false, code: "invalid_request_error", message: "temperature must be between 0 and " + tempMax, param: "temperature" };
  }
  out.temperature = t.value;
  const p = num("top_p", body.top_p);
  if (!p.ok) return p;
  if (p.value !== undefined && (p.value <= 0 || (topPMax !== null && p.value > topPMax))) {
    return { ok: false, code: "invalid_request_error", message: "top_p must be between 0 (exclusive) and " + topPMax, param: "top_p" };
  }
  out.top_p = p.value;
  const m = num("max_tokens", body.max_tokens);
  if (!m.ok) return m;
  if (m.value !== undefined && (!Number.isInteger(m.value) || m.value < 1 || (maxTokMax !== null && m.value > maxTokMax))) {
    return { ok: false, code: "invalid_request_error", message: "max_tokens must be an integer between 1 and " + maxTokMax, param: "max_tokens" };
  }
  out.max_tokens = m.value;
  return { ok: true, sampling: out };
}

// tool_choice: "auto" (default), "none" (no tools offered), or
// {type:"function", function:{name}} naming one builtin or one connected
// MCP tool. Anything else is a 400. The name is checked here; the
// enabled check runs in runChatLoop against the live overrides.
function validateToolChoice(body) {
  const tc = body.tool_choice;
  if (tc === undefined || tc === null || tc === "auto") return { ok: true, toolChoice: { mode: "auto" } };
  if (tc === "none") return { ok: true, toolChoice: { mode: "none" } };
  if (typeof tc === "object" && tc.type === "function" && tc.function && typeof tc.function.name === "string") {
    const name = tc.function.name;
    if (!BUILTIN_TOOLS.some((t) => t.name === name) && !offeredMcpTools(null).some((t) => t.name === name)) {
      return { ok: false, code: "invalid_request_error", message: "unknown tool in tool_choice: " + name, param: "tool_choice" };
    }
    return { ok: true, toolChoice: { mode: "function", name } };
  }
  return { ok: false, code: "invalid_request_error", message: "tool_choice must be \"auto\", \"none\", or {type:\"function\", function:{name}}", param: "tool_choice" };
}

// One validation for the whole OpenAI request, so the JSON and SSE
// paths refuse the same bad input before any work (and before any SSE
// header). Runs validateChatInput first (messages + routing), then
// sampling, model, tool_choice. Returns the parsed values for
// runChatLoop's 5th argument.
// Phase AX: the OpenAI `user` field is the client's end-user label
// (abuse-monitoring identifier, OpenAI semantics). It is passed
// through to the provider, never used for auth — the authenticated
// gateway user is separate. Non-string or over-long values are 400.
function validateUserField(body) {
  const u = body && body.user;
  if (u === undefined || u === null) return { ok: true, user: undefined };
  if (typeof u !== "string" || !u.trim() || u.length > 256) {
    return { ok: false, code: "invalid_request_error", message: "user must be a non-empty string of at most 256 characters", param: "user" };
  }
  return { ok: true, user: u };
}

function validateOpenaiParams(body) {
  const checked = validateChatInput(body);
  if (!checked.ok) {
    return { ok: false, status: checked.status, code: "invalid_request_error", message: checked.error, param: "messages" };
  }
  const sampling = validateSampling(body);
  if (!sampling.ok) return { ok: false, status: 400, code: sampling.code, message: sampling.message, param: sampling.param };
  const model = resolveClientModel(body);
  if (!model.ok) return { ok: false, status: model.status, code: model.code, message: model.message, param: model.param };
  const toolChoice = validateToolChoice(body);
  if (!toolChoice.ok) return { ok: false, status: 400, code: toolChoice.code, message: toolChoice.message, param: toolChoice.param };
  const user = validateUserField(body);
  if (!user.ok) return { ok: false, status: 400, code: user.code, message: user.message, param: user.param };
  return { ok: true, route: checked.route, input: checked.input, sampling: sampling.sampling, modelOverride: model.real, modelAlias: model.alias, toolChoice: toolChoice.toolChoice, user: user.user };
}

// Text of one message: a string as-is; a parts array joined from its
// text parts (image/audio parts carry no text). Used by routing,
// history caps and the usage estimate — one extractor, not three.
function messageText(m) {
  if (!m || typeof m !== "object") return "";
  if (typeof m.content === "string") return m.content;
  if (Array.isArray(m.content)) {
    return m.content
      .map((p) => {
        if (typeof p === "string") return p;
        if (p && p.type === "text" && typeof p.text === "string") return p.text;
        return "";
      })
      .filter(Boolean)
      .join("\n");
  }
  return "";
}

// True when a message carries an image_url or input_audio part — the
// two part types the media capability gate covers.
function messageHasMedia(m) {
  if (!m || !Array.isArray(m.content)) return false;
  return m.content.some((p) => p && (p.type === "image_url" || p.type === "input_audio"));
}

// Phase AY: when NO provider serving the resolved model is mapped to
// the image service, the request still goes to completion (operator
// direction) — but the media part itself never reaches a model that
// cannot take it. Each media part becomes an honest text placeholder
// the model can see and answer about truthfully ("I cannot see the
// attached image"), instead of a silent provider-side strip or a
// hard 400. When a mapped candidate exists the parts travel intact.
function mediaPlaceholderMessages(messages) {
  return (Array.isArray(messages) ? messages : []).map((m) => {
    if (!m || !Array.isArray(m.content)) return m;
    const content = m.content.map((part) => {
      if (part && part.type === "image_url") {
        return { type: "text", text: "[image attached — no image model is mapped to the image service, so you cannot see this image; say so honestly if asked about it]" };
      }
      if (part && part.type === "input_audio") {
        return { type: "text", text: "[audio attached — no audio model is mapped to the audio service, so you cannot hear this audio; say so honestly if asked about it]" };
      }
      return part;
    });
    return { ...m, content };
  });
}

// Usage when the provider reports none: prompt tokens from the messages
// actually sent (callModel reports the estimate), completion tokens from
// the answer text. The estimator is modules/system-prompt.js
// estimateTokens (ASCII ~4 chars/token, non-ASCII ~1.5); the doc says
// so. Never presented as provider counts.
function fallbackUsage(promptEstimate, answer) {
  const completion = estimateTokens(answer || "");
  const prompt = Number.isFinite(promptEstimate) ? Math.max(0, Math.floor(promptEstimate)) : 0;
  return { prompt_tokens: prompt, completion_tokens: completion, total_tokens: prompt + completion };
}

// The loop's internal records -> OpenAI tool_calls: the tool that
// actually ran (never the dispatch_tool wrapper), its parsed args, and
// the provider's call id. Nameless records (a malformed call the loop
// could not parse) are dropped — inventing a name would be a lie.
function openaiToolCalls(toolCalls) {
  const out = [];
  for (const tc of Array.isArray(toolCalls) ? toolCalls : []) {
    if (!tc || typeof tc.name !== "string" || !tc.name) continue;
    out.push({
      id: typeof tc.id === "string" && tc.id ? tc.id : "call_" + out.length,
      type: "function",
      function: { name: tc.name, arguments: JSON.stringify(tc.args || {}) },
    });
  }
  return out.length ? out : null;
}

// The enabled provider row serving one real model name (priority
// order), for callers that need a provider without a chat call
// (embeddings). Null when nothing serves it.
function resolveModelRow(realName) {
  if (!state.db || !realName) return null;
  try {
    return state.db.prepare(
      "SELECT m.provider, m.name, m.api_model FROM models m " +
      "JOIN providers p ON p.id = m.provider " +
      "WHERE m.name = ? AND m.enabled = 1 AND p.enabled = 1 " +
      "ORDER BY m.priority ASC LIMIT 1",
    ).get(realName) || null;
  } catch (_) {
    return null;
  }
}

// Phase AT service lookup, Phase AY fallback. The route asks the
// service mapping (lib/service-mapping.js) which models are mapped
// to the service — never a provider id or a capability flag.
// Returns {ok:true, provider, model} when a model is mapped (the
// caller then fails closed on the missing adapter), or
// {ok:false, noMapping:true, alias} when the service has NO mapped
// model: Phase AY sends those requests through the normal chat loop
// and answers honestly (mapped:false, fallback:"chat-completion") —
// never fake audio/video bytes, never a bare 501. An asked alias
// that does not exist is still 404, and an asked model that is not
// mapped to a NON-empty service is still 400: the fallback never
// silently substitutes a different model for an asked one.
function resolveServiceRoute(service, modelAlias) {
  const found = resolveServiceModel(state.db, service, { modelAlias: modelAlias || "" });
  if (found.ok) return { ok: true, provider: found.provider, model: found.model };
  if (found.reason === "no-service-model") {
    const alias = typeof modelAlias === "string" ? modelAlias.trim() : "";
    if (alias) {
      let real = null;
      try {
        const row = state.db.prepare("SELECT model FROM agents WHERE alias = ?").get(alias);
        real = row && row.model ? row.model : null;
      } catch (_) {
        real = null;
      }
      if (!real) {
        return { ok: false, status: 404, code: "model_not_found", type: "invalid_request_error", message: "unknown model: " + alias, param: "model" };
      }
    }
    return { ok: false, noMapping: true, service, alias };
  }
  if (found.reason === "unknown-model") {
    return { ok: false, status: 404, code: "model_not_found", type: "invalid_request_error", message: "unknown model: " + (modelAlias || ""), param: "model" };
  }
  if (found.reason === "model-not-mapped") {
    return { ok: false, status: 400, code: "invalid_request_error", type: "invalid_request_error", message: "model " + (modelAlias || "") + " is not mapped to the " + service + " service", param: "model" };
  }
  return { ok: false, noMapping: true, service, alias: modelAlias || "" };
}

// The model alias a client asked for on a service route, from a JSON
// body ({model}) or from a multipart "model" text field. Empty string
// when the client asked for no model or the body cannot be read.
function serviceModelAlias(raw, contentType) {
  const ct = String(contentType || "");
  if (ct.indexOf("multipart/form-data") !== -1) {
    const boundary = parseBoundary(ct);
    if (!boundary) return "";
    try {
      const parsed = parseMultipart(raw, boundary);
      const m = parsed.fields && parsed.fields.model;
      return typeof m === "string" ? m.trim() : "";
    } catch (_) {
      return "";
    }
  }
  try {
    const body = JSON.parse(raw.toString("utf8"));
    return body && typeof body.model === "string" ? body.model.trim() : "";
  } catch (_) {
    return "";
  }
}

// The text/prompt a service request carries, for the Phase AY
// chat-completion fallback: speech input, video prompt, or a
// transcription prompt/text field (JSON or multipart). Empty string
// when the request carries no text at all (e.g. a bare audio file).
function serviceRequestText(raw, contentType) {
  const ct = String(contentType || "");
  const pick = (obj) => {
    if (!obj || typeof obj !== "object") return "";
    for (const key of ["prompt", "input", "text"]) {
      if (typeof obj[key] === "string" && obj[key].trim()) return obj[key].trim();
    }
    return "";
  };
  if (ct.indexOf("multipart/form-data") !== -1) {
    const boundary = parseBoundary(ct);
    if (!boundary) return "";
    try {
      const parsed = parseMultipart(raw, boundary);
      return pick(parsed.fields || {});
    } catch (_) {
      return "";
    }
  }
  try {
    return pick(JSON.parse(raw.toString("utf8")));
  } catch (_) {
    return "";
  }
}

// Phase AY: no model mapped to the service -> run the request text
// through the normal chat loop (handleChat, the one gate) and answer
// with an honest JSON: mapped:false, fallback:"chat-completion", the
// service name, and the model's answer. No audio/video bytes are
// ever fabricated. If the model cannot answer, handleChat's honest
// error is returned as-is — no hiding. The prompt tells the model
// the truth about the missing mapping so its answer is honest too.
async function handleServiceFallback(service, alias, text, user) {
  const requestText = typeof text === "string" ? text.trim() : "";
  const prompt = requestText
    ? "No model is mapped to the " + service + " service on this gateway, so this " +
      service + " request is being answered as a text chat completion instead. " +
      "Do not pretend you produced audio or video. Answer the request in text, " +
      "and say plainly that no " + service + " model is mapped. Request: " + requestText
    : "No model is mapped to the " + service + " service on this gateway, and the " +
      service + " request carried no text or prompt to answer. Reply in text, " +
      "saying plainly that no " + service + " model is mapped and that you cannot " +
      "process the uploaded media. Do not pretend you produced audio or video.";
  const body = { messages: [{ role: "user", content: prompt }] };
  if (alias) body.model = alias;
  const usageCtx = { route: "service-fallback:" + service, userId: user ? user.id : "" };
  const contextCtx = await resolveContextCtx(body, user);
  const out = await handleChat(body, usageCtx, contextCtx, null);
  if (out.status !== 200) return out;
  const choice = out.body.choices && out.body.choices[0];
  const answer = choice && choice.message ? choice.message.content : "";
  return {
    status: 200,
    body: {
      ok: true,
      mapped: false,
      fallback: "chat-completion",
      service,
      model: out.body.model || alias || null,
      answer,
      choices: out.body.choices,
      usage: out.body.usage,
    },
  };
}

// Phase Z: resolve [CALL:agent-id] markers in one answer (gap #39).
// One shared helper for chat (runChatLoop) and mission (handleMission),
// so the wiring is written once. The target agent answers ONLY the
// task, with the session's allowed tools; a failed call leaves its
// marker in place (recorded in the returned `calls`). The caller is
// built per resolution — the factory holds no state, only the caps.
// `toolRunner` is {dispatch, execute, dispatcherTool} for the session:
// the target call offers the session's ONE dispatcher tool (the raw
// builtin defs are not a provider schema); without it the call runs
// with no tools.
function resolveAgentCallsIn(answer, sourceId, counter, usageCtx, contextCtx, toolRunner) {
  const source = state.personas[sourceId];
  const caller = createAgentCaller({
    callModel,
    buildSystemPrompt,
    findAgent: (id) => state.personas[id] || null,
  });
  const runner = toolRunner || {};
  return caller.resolveAgentCalls(answer, {
    id: sourceId,
    name: source && source.name ? source.name : sourceId,
  }, {
    sessionId: contextCtx && contextCtx.sessionId ? contextCtx.sessionId : "",
    tools: runner.dispatcherTool ? [runner.dispatcherTool] : undefined,
    counter,
    usage: usageCtx,
    context: contextCtx,
    dispatch: runner.dispatch,
    execute: runner.execute,
  });
}

// The public agentCalls field: present only when something happened
// (a call, a skipped marker, or a cap stop) — a clean answer stays clean.
function agentCallsField(resolved) {
  if (!resolved) return undefined;
  if (resolved.calls.length === 0 && resolved.skipped.length === 0 && !resolved.stopped) return undefined;
  return { calls: resolved.calls, skipped: resolved.skipped, stopped: resolved.stopped };
}

// ─── Async drivers (the sync executor's logic, driven asynchronously) ──
// The shared chat core (Phase P): route the input, run the tool loop with
// the given chat factory, return the loop result. Both the JSON path
// (handleChat) and the SSE path (handleChatStream) use it, so the routing
// and the loop are written once. makeChat(agentId, counter) returns the
// loop's chat function: async (msgs, tools) => {ok, content, tool_calls, error}.
async function runChatLoop(body, makeChat, usageCtx, contextCtx, openai) {
  // Phase AS: an OpenAI-validated caller passes its parsed params
  // (validateOpenaiParams) — sampling, the client model, tool_choice.
  // The old path validates here; the OpenAI path already validated
  // before any work, so its result is trusted and never re-run.
  let checked = null;
  let input = null;
  let route = null;
  if (openai) {
    route = openai.route;
    input = openai.input;
  } else {
    checked = validateChatInput(body);
    if (!checked.ok) return { ok: false, status: checked.status, error: checked.error, agentId: checked.agentId };
    input = checked.input;
    route = checked.route;
  }
  const counter = { callsUsed: 0, maxCalls: 6 };
  // Phase AQ (D-14/D-17): the loop starts from the BOUNDED client
  // history — not just the last user message. A caller may supply
  // prebuilt messages (web chat: history + search context, system
  // messages kept); otherwise the bounded client history is used
  // (client system messages dropped — the gateway builds its own).
  // Either way the newest turn survives and the history is capped.
  let startMessages = Array.isArray(body.chatMessages)
    ? boundedHistory(body.chatMessages, true)
    : boundedHistory(body.messages, false);
  // Phase AS (gap #118): chat attachments. body.attachments holds
  // upload ids (POST /api/chat/upload). They join the LAST user
  // message as content parts — documents as text, photos as image_url,
  // audio as input_audio. An unknown id is a 400, never a silent drop.
  if (Array.isArray(body.attachments) && body.attachments.length) {
    let uploads;
    try {
      uploads = resolveAttachments(APP_ROOT, body.attachments);
    } catch (e) {
      return { ok: false, status: e && e.status ? e.status : 400, error: e && e.message ? e.message : "attachment-error", errorCode: e && e.code ? String(e.code).toLowerCase() : "attachment_error", errorParam: "attachments", agentId: route.agentId };
    }
    const parts = buildAttachmentParts(uploads);
    for (let i = startMessages.length - 1; i >= 0; i -= 1) {
      if (startMessages[i].role === "user") {
        const m = startMessages[i];
        const text = messageText(m);
        const content = [{ type: "text", text }];
        for (const p of parts) content.push(p);
        m.content = content;
        break;
      }
    }
  }
  // Phase AS: the media gate's input. A message with an image_url or
  // input_audio part needs a media-capable provider; callModel filters
  // the fallback candidates and fails media-not-supported when none
  // can take it.
  const mediaRequired = startMessages.some((m) => messageHasMedia(m));
  // Phase AQ (D-17): a caller may restrict the offered tools by name
  // (web chat: the interpreter's allowlist). No restriction means the
  // full builtin set, as before.
  let allowedNames = Array.isArray(body.allowedTools) ? body.allowedTools : null;
  // Phase AS: tool_choice. "none" offers no tools; a named function
  // restricts the offer to that one builtin. A named tool that is
  // disabled is a 400 (tool-disabled), not a silent fall back to auto.
  if (openai && openai.toolChoice) {
    if (openai.toolChoice.mode === "none") {
      allowedNames = [];
    } else if (openai.toolChoice.mode === "function") {
      allowedNames = [openai.toolChoice.name];
    }
  }
  const offeredTools = BUILTIN_TOOLS.filter((t) =>
    (!allowedNames || allowedNames.includes(t.name)) &&
    (!state.usage || state.usage.isToolEnabled(t.name)),
  ).concat(offeredMcpTools(allowedNames));
  if (openai && openai.toolChoice && openai.toolChoice.mode === "function" && offeredTools.length === 0) {
    return { ok: false, status: 400, error: "tool-disabled", agentId: route.agentId, errorCode: "tool-disabled", errorParam: "tool_choice" };
  }
  if (process.env.ZC_DEBUG_TOOLS === "1") console.log("[DBG-OFFER] " + offeredTools.map((t) => t.name).join(",") + " | allowed=" + JSON.stringify(allowedNames));
  const session = createSession({ tools: offeredTools, surface: "web-chat" });
  const dispatcherTool = buildDispatcherTool(session);
  // Phase AS: the OpenAI call options travel with the chat function —
  // sampling, the client model, the media gate. The loop calls chat
  // with (messages, tools); the wrapper adds the options as the third
  // argument so every makeChat site sees them without a new signature.
  const callOpts = {
    sampling: openai ? openai.sampling : undefined,
    modelOverride: openai ? openai.modelOverride : undefined,
    mediaRequired,
    // Phase AX: the client's end-user label rides to the provider
    // (see validateUserField) — the AW page sends the logged-in id.
    user: openai ? openai.user : undefined,
  };
  const chatFn = makeChat(route.agentId, counter);
  const chatWithOpts = (msgs, tools) => chatFn(msgs, tools, callOpts);
  let called;
  if (dispatcherTool) {
    const loop = createToolLoop({
      chat: chatWithOpts,
      dispatch: (call) => { const r = dispatch(session, call); if (process.env.ZC_DEBUG_TOOLS === "1") console.log("[DBG-DISP] " + JSON.stringify(call) + " -> " + JSON.stringify(r).slice(0, 160)); return r; },
      execute: chatToolExecutor(),
      maxIterations: 5,
    });
    const looped = await loop.run(startMessages, [dispatcherTool]);
    called = {
      ok: looped.ok,
      answer: looped.answer,
      callsUsed: looped.callsUsed,
      toolCalls: looped.toolCalls,
      reason: looped.reason,
      usage: looped.usage || null,
      promptEstimate: looped.promptEstimate || null,
    };
  } else {
    const one = await chatWithOpts(startMessages, undefined);
    called = {
      ok: one.ok,
      answer: one.content || "",
      callsUsed: counter.callsUsed,
      // Phase AS: no dispatcher tool was offered (tool_choice "none"
      // or every builtin disabled), so no tool ran. A provider
      // tool_call here is unexecuted — it is NOT reported as a
      // tool_call, or the client would be told a tool ran that did not.
      toolCalls: null,
      reason: one.error,
      usage: one.usage || null,
      promptEstimate: one.promptEstimate || null,
    };
  }
  // Phase Q: record the tool calls (name + ok) and the domain request.
  if (state.usage) {
    try {
      for (const tc of Array.isArray(called.toolCalls) ? called.toolCalls : []) {
        if (tc && typeof tc.name === "string") state.usage.trackToolUsage(tc.name, { ok: tc.ok !== false });
      }
      if (route.domain) state.usage.trackDomainRequest(route.domain, { ok: called.ok });
    } catch (e) {
      console.warn("[USAGE] record failed: " + (e && e.message ? e.message : String(e)));
    }
  }
  if (!called.ok) {
    // Phase AS: the failure carries an OpenAI error code + param when
    // the caller is the OpenAI surface, so handleChat/handleChatStream
    // can answer with the OpenAI shape instead of a gateway string.
    // media-not-supported is a client error (400); everything else
    // stays a 503 (a provider/model problem, not a bad request).
    const err = { ok: false, error: called.reason, agentId: route.agentId, callsUsed: called.callsUsed };
    if (called.reason === "media-not-supported") {
      err.status = 400;
      err.error = "this model cannot receive image or audio input";
      err.errorCode = "media_not_supported";
      err.errorParam = "messages";
    } else {
      err.status = 503;
    }
    return err;
  }
  // Phase Z: resolve [CALL:agent-id] markers in the answer (gap #39).
  // This covers handleChat, handleChatStream and streamWsChat — one
  // shared path, no duplicated wiring. Streaming already sent the raw
  // tokens (markers included); this fixes only the stored/verified
  // answer, a known limit recorded in the Phase Z doc.
  const resolvedCalls = await resolveAgentCallsIn(
    called.answer, route.agentId, counter, usageCtx, contextCtx,
    {
      dispatch: (call) => dispatch(session, call),
      execute: createBuiltinExecutor({ workingDir: APP_ROOT }).execute,
      dispatcherTool,
    },
  );
  return {
    ok: true,
    answer: resolvedCalls.text,
    callsUsed: counter.callsUsed,
    toolCalls: called.toolCalls || undefined,
    // Phase AS: usage + the prompt estimate ride out of the loop so
    // the OpenAI surface can answer usage honestly (provider counts
    // when reported, the estimate otherwise) without a second call.
    usage: called.usage || null,
    promptEstimate: called.promptEstimate || null,
    agentId: route.agentId,
    domain: route.domain,
    agentCalls: agentCallsField(resolvedCalls),
  };
}

async function handleChat(body, usageCtx, contextCtx, openaiParams) {
  // Phase AS: validateOpenaiParams (sampling, client model, tool_choice)
  // runs here for the /v1 surface — before any work — and the parsed
  // values ride into runChatLoop as its 5th argument. The old path
  // (web chat / WS) still validates inside runChatLoop.
  const params = openaiParams || validateOpenaiParams(body);
  if (!params.ok) {
    return { status: params.status || 400, body: openaiErrorBody(params.code, params.message, "invalid_request_error", params.param) };
  }
  const out = await runChatLoop(body, (agentId, counter) => async (msgs, tools, callOpts) => {
    const r = await callModel(agentId, msgs, counter, tools, { usage: usageCtx, context: contextCtx, sampling: callOpts && callOpts.sampling, modelOverride: callOpts && callOpts.modelOverride, mediaRequired: callOpts && callOpts.mediaRequired, user: callOpts && callOpts.user });
    return {
      ok: r.ok,
      content: r.answer || "",
      tool_calls: r.tool_calls || null,
      error: r.reason,
      usage: r.usage || null,
      promptEstimate: r.promptEstimate || null,
    };
  }, usageCtx, contextCtx, params);
  if (!out.ok) {
    // Phase AS: the OpenAI error shape. media-not-supported is a 400
    // with its code; the loop's other failures keep the 503 they had.
    return { status: out.status || 503, body: openaiErrorBody(out.errorCode || "server_error", out.error || "provider-failed", out.errorCode ? "invalid_request_error" : "server_error", out.errorParam || null) };
  }
  const input = lastUserInput(body.messages);
  // The answer is stripped of real model names before it leaves (gap: M5),
  // and the model field is the alias, never the real name (gap: L4 — the
  // non-loop path returned called.model, which is the real name).
  const answer = sanitizeAnswer(out.answer);
  // Phase R: save what the agent said, so the next call in this session
  // can load it (layer 3 of the context pack). The SAVED answer is the
  // stripped one — the raw answer (with the real model name) must never
  // be stored, or the next call would send it back to the provider.
  saveAgentTurn(out.agentId, contextCtx, input, answer);
  const verification = verifySingle(answer, input, realModelNames());
  // Phase AS: the message carries OpenAI tool_calls — the record of the
  // calls the gateway already executed server-side (the loop), not a
  // request for the client to execute them. finish_reason stays "stop".
  // usage is the provider's counts when reported, else the honest
  // fallback (prompt estimate + completion estimate) — the doc says
  // which is which.
  const message = { role: "assistant", content: answer };
  const toolCalls = openaiToolCalls(out.toolCalls);
  if (toolCalls) message.tool_calls = toolCalls;
  return {
    status: 200,
    body: {
      id: "chatcmpl-thin-" + Date.now().toString(36),
      object: "chat.completion",
      created: Math.floor(Date.now() / 1000),
      model: params.modelAlias || agentAlias(out.agentId),
      choices: [{ index: 0, message, finish_reason: "stop" }],
      usage: out.usage || fallbackUsage(out.promptEstimate, answer),
      agentId: out.agentId,
      domain: out.domain,
      verification,
      callsUsed: out.callsUsed,
      toolCalls: out.toolCalls || undefined,
      agentCalls: out.agentCalls,
    },
  };
}

// Streaming chat (Phase P, SSE). Writes OpenAI-compatible chunks as the
// tokens arrive, then a verification event, a final chunk and [DONE].
// The verification runs on the full answer (after the loop), so it is
// reported at the end — streaming cannot wait for it, but the client is
// told whether the answer passed. A provider failure ends the stream with
// an error event (no [DONE]).
// Phase AS: completionShape turns the chunks into the legacy shape
// (/v1/completions: text + finish_reason, usage the same). The terminal
// chunk carries delta.tool_calls (chat shape only) so a tool call is
// never a raw text token pretending to be content, and a final usage
// chunk (choices: []) precedes [DONE] when usage is known — the
// OpenAI stream_options.include_usage pattern.
async function handleChatStream(body, res, usageCtx, contextCtx, openaiParams, completionShape) {
  // Phase AQ (D-18): validate BEFORE sending headers. A bad input gets
  // a JSON 400 — the old code sent 200 first and then an SSE error
  // event, so the same bad input answered 400 on JSON and 200 on SSE.
  const params = openaiParams || validateOpenaiParams(body);
  if (!params.ok) {
    sendOpenaiError(res, params.status || 400, params.code, params.message, "invalid_request_error", params.param);
    return;
  }
  res.writeHead(200, {
    ...trustHeaders(),
    "content-type": "text/event-stream",
    "cache-control": "no-cache",
    connection: "keep-alive",
    "x-accel-buffering": "no",
  });
  const id = "chatcmpl-thin-" + Date.now().toString(36);
  const created = Math.floor(Date.now() / 1000);
  const alias = params.modelAlias || null;
  const object = completionShape ? "text_completion" : "chat.completion";
  const chunkObject = completionShape ? "text_completion.chunk" : "chat.completion.chunk";
  let modelField = alias;
  let sentRole = false;
  // Raw SSE tap: every emitted payload is validated against the OpenAI
  // chat-completions event schema. A violation is logged with the exact
  // raw frame, provider, model and chunk index — the client's
  // "Invalid <route> stream event" never names the frame.
  const tap = sseWire.open({ route: "chat-completions" });
  const writeChunk = (content) => {
    const delta = completionShape
      ? { text: content }
      : (sentRole ? { content } : { role: "assistant", content });
    sentRole = true;
    const chunk = {
      id, object: chunkObject, created,
      model: modelField,
      choices: [{ index: 0, delta, finish_reason: null }],
    };
    tap.emitFrame(chunk, { event: "chunk" });
    res.write("data: " + JSON.stringify(chunk) + "\n\n");
  };
  const out = await runChatLoop(body, (agentId, counter) => {
    if (!modelField) modelField = agentAlias(agentId);
    tap.setMeta({ agent: agentId });
    return async (msgs, tools, callOpts) => {
      const r = await callModelStream(agentId, msgs, counter, tools, writeChunk, { usage: usageCtx, context: contextCtx, sampling: callOpts && callOpts.sampling, modelOverride: callOpts && callOpts.modelOverride, mediaRequired: callOpts && callOpts.mediaRequired, user: callOpts && callOpts.user, onProvider: tap.setProvider });
      return {
        ok: r.ok,
        content: r.answer || "",
        tool_calls: r.tool_calls || null,
        error: r.reason,
        usage: r.usage || null,
        promptEstimate: r.promptEstimate || null,
      };
    };
  }, usageCtx, contextCtx, params).catch((e) => {
    // A throw mid-stream must still end the response (never hang the
    // client on an open SSE connection).
    return { ok: false, error: "provider-failed", _thrown: e };
  });
  if (!out.ok) {
    const errBody = openaiErrorBody(out.errorCode || "server_error", out.error || "provider-failed", out.errorCode ? "invalid_request_error" : "server_error", out.errorParam || null);
    tap.emitFrame(errBody, { event: "error" });
    res.write("event: error\ndata: " + JSON.stringify(errBody) + "\n\n");
    tap.close();
    res.end();
    return;
  }
  const input = lastUserInput(body.messages);
  const answer = sanitizeAnswer(out.answer);
  // Phase R: save what the agent said, so the next call in this session
  // can load it (layer 3 of the context pack).
  saveAgentTurn(out.agentId, contextCtx, input, answer);
  // Verification is computed only when the caller opted in
  // (body.verify === true). It is a named event, NOT part of the OpenAI
  // chunk shape: writing it unconditionally put a data frame with no
  // choices[] into the stream, and strict OpenAI clients rejected the
  // whole response ("Invalid ... stream event").
  if (body && body.verify === true) {
    const verification = verifySingle(answer, input, realModelNames());
    tap.emitFrame(verification, { event: "verification" });
    res.write("event: verification\ndata: " + JSON.stringify(verification) + "\n\n");
  }
  // The terminal chunk: finish_reason stop, and (chat shape only) the
  // tool_calls the gateway executed. Then the usage chunk, then [DONE].
  const terminalDelta = {};
  const toolCalls = completionShape ? null : openaiToolCalls(out.toolCalls);
  if (toolCalls) terminalDelta.tool_calls = toolCalls;
  const terminalChunk = {
    id, object: chunkObject, created,
    model: modelField,
    choices: [{ index: 0, delta: terminalDelta, finish_reason: "stop" }],
  };
  tap.emitFrame(terminalChunk, { event: "terminal" });
  res.write("data: " + JSON.stringify(terminalChunk) + "\n\n");
  const usage = out.usage || fallbackUsage(out.promptEstimate, answer);
  const usageChunk = {
    id, object: chunkObject, created,
    model: modelField,
    choices: [],
    usage,
  };
  tap.emitFrame(usageChunk, { event: "usage" });
  res.write("data: " + JSON.stringify(usageChunk) + "\n\n");
  tap.emitRaw("[DONE]", { event: "done" });
  tap.close();
  res.write("data: [DONE]\n\n");
  res.end();
}

// Phase U/BA: one MCP tool call over WebSocket AND POST /mcp. Two call
// shapes converge here: dispatch_tool {tool,args} and the legacy direct
// name {tool,args}. Both go through executeToolCall -> tool-dispatcher
// .dispatch (validation, fail-closed) -> one executor branch. Only safe
// tools are in the register: the loop builtins (get_time, calculate),
// get_working_dir (the bound dir's basename, never an absolute path),
// and connected external MCP servers by name. Privileged tools are not
// registered, so they stay unknown-tool. A tool the admin disabled
// (Phase Q) is tool-disabled. Returns {content} or {error}; never throws.
// Phase BC: a connector tool uses the admin/shared connector config only.
// The MCP surface is machine-to-machine, so it never borrows a user's own
// connection; an unconnected connector returns a fail-closed error.
async function runConnectorTool(call) {
  try {
    const result = await connectors.actions.executeCustomerAction(state.db, {
      connector: call.connector,
      action: call.action,
      params: call.args,
      userId: "",
    });
    const body = result && result.body ? result.body : { error: "connector-failed" };
    if (result.status >= 200 && result.status < 300) {
      return { content: [{ type: "text", text: JSON.stringify(body) }] };
    }
    return { error: body.error || body.reason || "connector-failed" };
  } catch (_) {
    return { error: "connector-failed" };
  }
}

async function executeWsMcpTool(workingDir, tool, args) {
  return executeToolCall({
    register: mcpToolRegister(),
    workingDir,
    tool,
    args,
    isEnabled: (name) => !state.usage || state.usage.isToolEnabled(name),
    executeBuiltin: (call) => createBuiltinExecutor({ workingDir }).execute(call),
    executeExternal: (call) => runExternalTool(call.name, call.args),
    executeConnector: (call) => runConnectorTool(call),
  });
}

// Phase U: one chat message over WebSocket. Mirrors handleChatStream:
// route + tool loop + callModelStream, deltas as they arrive (already
// holdback-sanitized by the provider layer), final answer sanitized.
// Returns {ok, answer, agentId, model, verification} or {ok:false, error}.
async function streamWsChat(msg, user, onDelta) {
  const text =
    typeof msg.message === "string"
      ? msg.message
      : typeof msg.content === "string"
        ? msg.content
        : "";
  const body = {
    messages: [{ role: "user", content: text }],
    agentId: typeof msg.agent_id === "string" ? msg.agent_id : undefined,
  };
  const contextCtx = await resolveContextCtx(
    { project: typeof msg.project === "string" ? msg.project : undefined },
    user,
  );
  const usageCtx = { route: "ws-chat", userId: user && user.id ? user.id : "" };
  if (state.usage) state.usage.recordSessionTouch(usageCtx.userId, "ws-chat");
  if (state.contextPack) state.contextPack.updateClientHeartbeat(usageCtx.userId, user ? user.name : "");
  let alias = null;
  const out = await runChatLoop(body, (agentId, counter) => {
    alias = agentAlias(agentId);
    return async (msgs, tools, callOpts) => {
      const r = await callModelStream(agentId, msgs, counter, tools, (token) => {
        try {
          onDelta(token);
        } catch (_) {}
      }, { usage: usageCtx, context: contextCtx, sampling: callOpts && callOpts.sampling, modelOverride: callOpts && callOpts.modelOverride, mediaRequired: callOpts && callOpts.mediaRequired, user: callOpts && callOpts.user });
      return { ok: r.ok, content: r.answer || "", tool_calls: r.tool_calls || null, error: r.reason, usage: r.usage || null, promptEstimate: r.promptEstimate || null };
    };
  }, usageCtx, contextCtx).catch((e) => ({ ok: false, error: "provider-failed", _thrown: e }));
  if (!out.ok) return { ok: false, error: out.error || "chat-failed" };
  const input = lastUserInput(body.messages);
  const answer = sanitizeAnswer(out.answer);
  saveAgentTurn(out.agentId, contextCtx, input, answer);
  const verification = verifySingle(answer, input, realModelNames());
  return { ok: true, answer, agentId: out.agentId, model: alias, verification, agentCalls: out.agentCalls };
}

// The web interpreter's chat delegate (Phase P): one model call with the
// interpreter's messages (its system prompt is already built in, so no
// persona is prepended — opts.systemPrompt === null). Throws the
// provider's fixed reason on failure, so the route can map it to a 503.
// Phase AQ (D-17): the web UI's chat is the SAME chat-completion
// execution as /v1/chat/completions, so it runs through the same shared
// path (runChatLoop) — the routed agent's persona + context pack (no
// systemPrompt:null anymore), the bounded history the interpreter
// built, and the interpreter's tool allowlist. The interpreter's own
// generic system message stays as the first message (the pack is
// prepended ahead of it by callProviderOnce); the search results travel
// as the webContext system message. Tools: the delegate's names are
// intersected with the builtins inside runChatLoop — the web catalog's
// only tool today is web_search, which is already delivered as context,
// so no dispatcher tool is offered until the catalog gains an
// executable builtin (then it appears automatically, no code change).
async function webChatReply({ messages, tools }, usageCtx, contextCtx) {
  const out = await runChatLoop(
    { messages, chatMessages: messages, allowedTools: tools },
    (agentId, counter) => async (msgs, t, callOpts) => {
      const r = await callModel(agentId, msgs, counter, t, { usage: usageCtx, context: contextCtx, sampling: callOpts && callOpts.sampling, modelOverride: callOpts && callOpts.modelOverride, mediaRequired: callOpts && callOpts.mediaRequired, user: callOpts && callOpts.user });
      return { ok: r.ok, content: r.answer || "", tool_calls: r.tool_calls || null, error: r.reason, usage: r.usage || null, promptEstimate: r.promptEstimate || null };
    },
    usageCtx, contextCtx,
  );
  if (!out.ok) throw new Error(out.error);
  const answer = sanitizeAnswer(out.answer);
  saveAgentTurn(out.agentId, contextCtx, lastUserInput(messages), answer);
  return { reply: answer };
}

// The web interpreter's streamChat delegate (Phase P): an async iterable
// of token strings, fed by callModelStream. A queue + poll connects the
// callback (onToken) and the async iterator; the interpreter frames the
// tokens (frameStream) and the route writes them as SSE. Phase AQ (D-17):
// same shared path as webChatReply — persona + pack, bounded history,
// the interpreter's tool allowlist.
async function* streamWebTokens({ messages, tools }, usageCtx, contextCtx) {
  const queue = [];
  let done = false;
  let failure = null;
  let agentId = null;
  const run = (async () => {
    try {
      const out = await runChatLoop(
        { messages, chatMessages: messages, allowedTools: tools },
        (id, counter) => {
          agentId = id;
          return async (msgs, t, callOpts) => {
            const r = await callModelStream(
              id, msgs, counter, t,
              (token) => { queue.push(token); },
              { usage: usageCtx, context: contextCtx, sampling: callOpts && callOpts.sampling, modelOverride: callOpts && callOpts.modelOverride, mediaRequired: callOpts && callOpts.mediaRequired, user: callOpts && callOpts.user },
            );
            return { ok: r.ok, content: r.answer || "", tool_calls: r.tool_calls || null, error: r.reason, usage: r.usage || null, promptEstimate: r.promptEstimate || null };
          };
        },
        usageCtx, contextCtx,
      );
      if (!out.ok) failure = new Error(out.error);
      else if (agentId) saveAgentTurn(agentId, contextCtx, lastUserInput(messages), sanitizeAnswer(out.answer));
    } catch (e) { failure = e; }
    done = true;
  })();
  while (!done || queue.length > 0) {
    if (queue.length > 0) { yield queue.shift(); continue; }
    if (done) break;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  await run;
  if (failure) throw failure;
}

// Phase AQ (D-19): the mission lives in ONE place now —
// modules/mission/mission-executor.js executeMission. This function is
// only the thin wrapper that injects the live dependencies (provider
// call, sanitization, pusher, [CALL:] resolution) and maps the result
// to an HTTP status. The old second copy of the 3-phase flow that lived
// here is gone; a fix in the executor reaches every mission caller.
async function handleMission(body, usageCtx, contextCtx) {
  const input = typeof body.input === "string" ? body.input : lastUserInput(body.messages);
  if (!input || !input.trim()) return { status: 400, body: { error: "no mission input" } };
  const text = String(input);
  const out = await executeMission(text, state.pool, async (agentId, messages, counter) => {
    const called = await callModel(agentId, messages, counter, undefined, { usage: usageCtx, context: contextCtx });
    return called.ok
      ? { ok: true, answer: called.answer }
      : { ok: false, reason: called.reason };
  }, {
    budget: body.budget,
    sanitize: sanitizeAnswer,
    verify: (answer) => verifyCodeClaims(answer, realModelNames()),
    onAgentAnswer: (agentId, answer) => saveAgentTurn(agentId, contextCtx, text, answer),
    pusher: state.pusher,
    resolveCalls: async (finalRaw, combinerId, counter) => {
      // Phase Z: resolve [CALL:agent-id] markers in the final answer
      // (gap #39) — the combiner is the source agent, the mission
      // counter is the shared budget, and only the safe builtins are
      // offered. The executor sanitizes the resolved text again
      // (Phase AO F-01); this closure only returns the resolved text
      // plus the agent-calls field.
      const missionTools = BUILTIN_TOOLS.filter((t) => !state.usage || state.usage.isToolEnabled(t.name));
      const missionSession = createSession({ tools: missionTools, surface: "web-chat" });
      const missionDispatcher = buildDispatcherTool(missionSession);
      const resolved = await resolveAgentCallsIn(
        finalRaw, combinerId, counter, usageCtx, contextCtx,
        {
          dispatch: (call) => dispatch(missionSession, call),
          execute: createBuiltinExecutor({ workingDir: APP_ROOT }).execute,
          dispatcherTool: missionDispatcher,
        },
      );
      return { text: resolved.text, agentCalls: agentCallsField(resolved) };
    },
  });
  if (!out.ok) {
    // A budget refusal is the client's fault (400); a failed provider
    // call is ours (503). The executor's reason tells them apart.
    if (out.reason === "over-call-budget" || out.reason === "too-many-agents") {
      return { status: 400, body: { error: out.reason, agents: out.agents, calls: out.calls } };
    }
    return { status: 503, body: { error: out.reason, agentId: out.agentId, agents: out.agents, callsUsed: out.callsUsed } };
  }
  return { status: 200, body: out };
}

// ─── Phase V: POST /api/connect (gap #132) ─────────────────────────────
// One JSON endpoint for editor/client connections: handshake, file
// actions, mission, agent/chat. Design: document/DESIGN-CONNECT-AUTH.md.
// Auth precedence (R1/R2, D1) — checked in this order, every action:
//   1. state.auth.authenticate(headers): a valid key/session wins, role
//      from the DB. Read actions for any role; write_file, mission and
//      agent/chat need role admin (fail-closed).
//   2. No key: body.session_id must name an existing, unexpired registry
//      session with metadata.keyless === true — read actions only. A
//      keyless handshake is allowed only when CONNECT_REQUIRE_API_KEY
//      was false at boot; with the default (true) it is 401.
//   3. Anything else -> 401, never a session, never a "reset".
// The keyless flag lives in the session's metadata (metadata.keyless) and
// comes only from the server-side env read at boot — never from client
// input. A keyless session has no authenticated user, so write/mission/
// agent on it are 403 even when the env is false. Responses carry the
// project slug / basename only — never an absolute server path (R5).
// File actions run through the Phase E working-dir manager (slug +
// realpath walk + dangling-link refusal), never a global working dir (R3).
// The Phase N rate-limit ledger applies under the key "connect": the
// entry check runs before dispatch, and a delegated mission/agent call
// that fails while a provider sits rate-limited in the same ledger
// marks "connect" limited for 60s (the same window callModel uses).

// Phase AR (audit D-08, review F-26): hasLeak covers server paths,
// the DB file and loopback IPs — but NOT real model names. A real
// model name is also a leak (alias-only: real names never leave the
// server), so the connect file branches check the content against the
// real model names the server knows. The names come from the models
// table (api_model is the real provider-side name) and the env
// provider lists — never hardcoded here. A name is refused in BOTH
// branches, so a read and a write refuse the same content.
function connectModelNameLeak(content) {
  const value = String(content || "");
  if (!value) return false;
  const names = new Set();
  try {
    for (const row of state.db.prepare("SELECT api_model FROM models").all()) {
      if (row && row.api_model) names.add(String(row.api_model));
    }
  } catch (_) {
    /* models table missing on an old DB — the env list still applies */
  }
  for (const key of Object.keys(process.env)) {
    const m = key.match(/^CUSTOM_PROVIDER_(\d+)_MODELS$/);
    if (!m) continue;
    for (const name of String(process.env[key] || "").split(",")) {
      const trimmed = name.trim();
      if (trimmed) names.add(trimmed);
    }
  }
  for (const name of names) {
    if (name && value.indexOf(name) !== -1) return true;
  }
  return false;
}

// Credential files are never read or written through this route.
function connectFileRefused(rel) {
  const base = String(rel || "").split("/").pop().toLowerCase();
  if (!base) return "empty-path";
  if (base === ".env" || base.startsWith(".env.")) return "credential-file";
  if (base.endsWith(".key") || base.endsWith(".pem")) return "credential-file";
  if (base.includes("credential")) return "credential-file";
  return null;
}

// CONNECT_REQUIRE_API_KEY parsed at boot. Empty/unknown -> true
// (fail-closed: a typo must never silently open keyless sessions).
function parseConnectRequireApiKey(raw) {
  const v = String(raw == null ? "" : raw).trim().toLowerCase();
  if (v === "") return true;
  if (v === "1" || v === "true" || v === "yes" || v === "on") return true;
  if (v === "0" || v === "false" || v === "no" || v === "off") return false;
  return true;
}

// Map a working-dir manager failure to the public status. An escape or a
// symlink refusal is 403 (a boundary attempt); a missing file is 404.
function connectFileErrorStatus(e) {
  const msg = e && e.message ? e.message : String(e);
  if (/escapes|symlink|must be relative/i.test(msg)) return 403;
  if (/cannot read file|cannot list files/i.test(msg)) return 404;
  return 400;
}

function connectNoteProviderRateLimit() {
  try {
    const report = state.health.rateLimitReport();
    for (const id of Object.keys(report)) {
      if (report[id] && report[id].limited) {
        state.health.setRateLimited("connect", 60000);
        return;
      }
    }
  } catch (_) {
    // The ledger must never break the route.
  }
}

// Create (never reuse) a connect session bound to one project. A fresh
// id per handshake, so a session never silently rebinds to another
// project's working dir. The keyless flag + project slug are stored in
// the session metadata and flushed to sessions.json.
function connectCreateSession(clientId, dir, slug, keyless, ip) {
  const session = state.sessions.createSession(
    clientId, "connect", ip || "", crypto.randomUUID(),
    { working_dir: dir, session_source: "connect", project: slug, keyless },
  );
  session.metadata = { ...(session.metadata || {}), project: slug, keyless };
  state.sessions.updateSession(session.id, { metadata: session.metadata });
  state.sessions.flushAllSessions();
  return session;
}

function connectPublicSession(session, slug, dir, role, keyless) {
  return {
    ok: true,
    session_id: session.id,
    project: slug,
    working_dir: path.basename(dir),
    keyless: keyless === true,
    role,
    expires_at: session.expires_at,
  };
}

async function connectHandshake(body, principal, req) {
  const slug = typeof body.project === "string" ? body.project : "";
  const dir = await resolveProjectDir(slug);
  if (!dir) return { status: 404, body: { error: "project-not-found", hint: "pass project=<slug> of an existing project" } };
  const ip = req.socket && req.socket.remoteAddress ? req.socket.remoteAddress : "";
  const keyless = state.connectRequireApiKey === false;
  if (principal) {
    const session = connectCreateSession(principal.user.id, dir, slug, keyless, ip);
    return { status: 200, body: connectPublicSession(session, slug, dir, principal.user.role, keyless) };
  }
  if (!keyless) {
    return { status: 401, body: { error: "unauthorized", reason: "api-key-required" } };
  }
  const session = connectCreateSession("keyless", dir, slug, true, ip);
  return { status: 200, body: connectPublicSession(session, slug, dir, "keyless", true) };
}

// The session a non-handshake action runs in: the authed user's own
// session (client_id must match), or a keyless-flagged session when
// there is no authenticated user. Returns {session, keyless} or null.
function connectLookupSession(body, principal) {
  const id = typeof body.session_id === "string" ? body.session_id : "";
  if (!id) return null;
  const session = state.sessions.getSession(id);
  if (!session) return null;
  if (principal) {
    if (session.client_id !== principal.user.id) return null;
    return { session, keyless: session.metadata && session.metadata.keyless === true };
  }
  if (!session.metadata || session.metadata.keyless !== true) return null;
  return { session, keyless: true };
}

// The project a session is bound to: the stored slug, verified against
// the stored working dir (a session must never drift to another project).
async function connectSessionProject(session) {
  const meta = session.metadata || {};
  const slug = typeof meta.project === "string" && meta.project
    ? meta.project
    : (typeof meta.working_dir === "string" && meta.working_dir ? path.basename(meta.working_dir) : "");
  if (!slug || !meta.working_dir) return null;
  const dir = await resolveProjectDir(slug);
  if (!dir || path.resolve(dir) !== path.resolve(meta.working_dir)) return null;
  return { slug, dir };
}

async function handleConnect(body, req) {
  const action = body && typeof body.action === "string" ? body.action : "";
  if (!action) return { status: 400, body: { error: "action is required" } };
  const authed = state.auth.authenticate(req.headers || {});
  const principal = authed.ok ? { user: authed.user } : null;
  // Phase N ledger, key "connect" — an entry here throttles the route
  // before any action runs; the admin reset clears it with the rest.
  if (state.health) {
    const limited = state.health.checkRateLimit("connect");
    if (limited && limited.limited) {
      return { status: 429, body: { error: "rate-limited", retryAfterMs: limited.retryAfterMs } };
    }
  }
  if (action === "handshake") return connectHandshake(body, principal, req);
  const found = connectLookupSession(body, principal);
  if (!found) return { status: 401, body: { error: "unauthorized", reason: "bad-session" } };
  const { session, keyless } = found;
  const project = await connectSessionProject(session);
  if (!project) return { status: 403, body: { error: "session-project-mismatch" } };
  const { slug, dir } = project;
  const role = principal ? principal.user.role : "keyless";
  const isAdmin = principal !== null && principal.user.role === "admin";
  const usageCtx = { route: "connect-" + action, userId: principal ? principal.user.id : "" };
  const contextCtx = { projectDir: dir, sessionId: session.id, slug };
  if (action === "info") {
    return { status: 200, body: connectPublicSession(session, slug, dir, role, keyless) };
  }
  if (action === "read_file" || action === "write_file" || action === "list_directory") {
    const rel = typeof body.path === "string" ? body.path : "";
    if (action !== "list_directory" && !rel) {
      return { status: 400, body: { error: "path is required" } };
    }
    if (action === "write_file" && !isAdmin) {
      return { status: 403, body: { error: "forbidden", reason: "admin-role-required" } };
    }
    if (action !== "list_directory") {
      const refused = connectFileRefused(rel);
      if (refused) return { status: 403, body: { error: "file-refused", reason: refused } };
    }
    try {
      if (action === "read_file") {
        const content = await state.workingDir.readFile(slug, rel);
        const bytes = Buffer.byteLength(content, "utf8");
        if (bytes > sizeLimit("CONNECT_READ_MAX_BYTES")) {
          return { status: 413, body: { error: "file-too-large", limit: sizeLimit("CONNECT_READ_MAX_BYTES") } };
        }
        if (hasLeak(content)) {
          return { status: 403, body: { error: "content-refused", reason: "leak-check" } };
        }
        // Phase AR (audit D-08): a real model name is a leak too.
        if (connectModelNameLeak(content)) {
          return { status: 403, body: { error: "content-refused", reason: "leak-check" } };
        }
        return { status: 200, body: { ok: true, action, session_id: session.id, project: slug, path: rel, bytes, content } };
      }
      if (action === "write_file") {
        const content = typeof body.content === "string" ? body.content : null;
        if (content === null) return { status: 400, body: { error: "content is required" } };
        const bytes = Buffer.byteLength(content, "utf8");
        if (bytes > sizeLimit("CONNECT_WRITE_MAX_BYTES")) {
          return { status: 413, body: { error: "file-too-large", limit: sizeLimit("CONNECT_WRITE_MAX_BYTES") } };
        }
        // Phase AR (audit D-08, review F-26): read_file refused leaking
        // content, write_file did not — a real model name could be written
        // to disk through the same route. Same checks, same refusal.
        if (hasLeak(content)) {
          return { status: 403, body: { error: "content-refused", reason: "leak-check" } };
        }
        if (connectModelNameLeak(content)) {
          return { status: 403, body: { error: "content-refused", reason: "leak-check" } };
        }
        const written = await state.workingDir.writeFile(slug, rel, content);
        return { status: 200, body: { ok: true, action, session_id: session.id, project: slug, path: rel, bytes: written.bytes } };
      }
      const entries = await state.workingDir.listFiles(slug, rel || "");
      return { status: 200, body: { ok: true, action, session_id: session.id, project: slug, path: rel || "", entries } };
    } catch (e) {
      const status = connectFileErrorStatus(e);
      return { status, body: { error: status === 403 ? "path-outside-project" : status === 404 ? "file-not-found" : "file-error" } };
    }
  }
  if (action === "mission") {
    if (!isAdmin) return { status: 403, body: { error: "forbidden", reason: "admin-role-required" } };
    const out = await handleMission({ input: body.input, budget: body.budget }, usageCtx, contextCtx);
    if (out.status === 503) connectNoteProviderRateLimit();
    return out;
  }
  if (action === "agent" || action === "chat") {
    if (!isAdmin) return { status: 403, body: { error: "forbidden", reason: "admin-role-required" } };
    const out = await handleChat(
      { messages: body.messages, agentId: body.agentId, project: slug },
      usageCtx, contextCtx,
    );
    if (out.status === 503) connectNoteProviderRateLimit();
    return out;
  }
  return { status: 400, body: { error: "unknown-action", action } };
}

// ─── HTTP ──────────────────────────────────────────────────────────────
// Phase AP (D-04): the raw body reader, shared by readBody and the
// admin-routes ctx (which parses the JSON itself). Same size cap, same
// errors — only the parse moved out.
// Phase AS: the raw body as a Buffer (multipart + JSON-RPC need the
// bytes; the string form is a decode of the same read). One reader,
// one cap — readRawBody is a thin decode over it, no duplication.
function readRawBodyBuffer(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on("data", (c) => {
      size += c.length;
      if (size > sizeLimit("MAX_BODY_SIZE")) {
        reject(new Error("body-too-large"));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
  });
}

function readRawBody(req) {
  return readRawBodyBuffer(req).then((buf) => buf.toString("utf8"));
}

// ─── Phase AS: MCP over HTTP (Streamable HTTP, JSON form) ─────────────
// GET /api/config/mcp advertised publicUrl + "/mcp" while POST /mcp was
// a 404. The gateway now serves it itself: modules/mcp-protocol.js
// owns version negotiation + the initialize result, and
// executeWsMcpTool (Phase U) owns tools/call — the same safe tools as
// the WebSocket MCP path, so one tool surface, not two. Sessions are
// in-memory, capped at 100 (oldest evicted), and identified by a
// crypto.randomUUID() — never sessionIdFor (deterministic, predictable).
// Notifications get 202 with no reply; an unknown method is -32601;
// parse error -32700; invalid request -32600. GET /mcp is 405: the SSE
// stream form is not offered — POST + WebSocket /ws cover MCP.
const mcpHttpSessions = new Map();
const MCP_HTTP_SESSION_CAP = 100;

// Phase BA: the tool register behind tools/list and tools/call. One
// source (BUILTIN_TOOLS + get_working_dir + connected external MCP),
// one generated schema, one executor.
function mcpToolRegister() {
  let external = [];
  try {
    external = state.mcpRegistry ? state.mcpRegistry.getAllTools() : [];
  } catch (_) {
    external = [];
  }
  return buildToolRegister({
    builtins: BUILTIN_TOOLS,
    externalTools: external,
    connectorTools: connectors.mcpTools.listConnectorTools(),
    includeWorkingDir: true,
  });
}

function mcpToolsList() {
  // One MCP tool, not a catalog: parameters live in its generated schema.
  return [buildDispatchTool(mcpToolRegister())];
}

function mcpJsonRpcError(id, code, message) {
  return { jsonrpc: "2.0", id: id === undefined ? null : id, error: { code, message } };
}

async function handleMcpHttp(req, res, rawBody) {
  let msg;
  try {
    msg = JSON.parse(rawBody);
  } catch (_) {
    sendJson(res, 400, mcpJsonRpcError(null, -32700, "Parse error"));
    return;
  }
  const isBatch = Array.isArray(msg);
  const calls = isBatch ? msg : [msg];
  if (calls.length === 0 || calls.some((c) => !c || typeof c !== "object" || c.jsonrpc !== "2.0" || typeof c.method !== "string")) {
    sendJson(res, 400, mcpJsonRpcError(null, -32600, "Invalid Request"));
    return;
  }
  const sessionId = req.headers["mcp-session-id"];
  const isNotification = (c) => c.id === undefined || c.id === null;
  // initialize creates the session; every other method needs one.
  const first = calls.find((c) => !isNotification(c));
  if (first && first.method !== "initialize" && (!sessionId || !mcpHttpSessions.has(sessionId))) {
    sendJson(res, 400, mcpJsonRpcError(first.id, -32002, "Unknown session: initialize first"));
    return;
  }
  const results = [];
  let newSessionId = null;
  let negotiatedVersion = null;
  for (const call of calls) {
    const id = call.id === undefined ? null : call.id;
    const reply = (result) => ({ jsonrpc: "2.0", id, result });
    const fail = (code, message) => mcpJsonRpcError(id, code, message);
    if (isNotification(call)) continue;
    if (call.method === "initialize") {
      const requested = call.params && call.params.protocolVersion;
      const negotiated = negotiateProtocolVersion(requested);
      if (!negotiated.supported) {
        results.push(fail(-32602, "Unsupported protocol version"));
        continue;
      }
      const sid = crypto.randomUUID();
      let workingDir = null;
      if (call.params && Array.isArray(call.params.roots) && call.params.roots.length) {
        try {
          const ws = bootstrapWorkspace({ roots: call.params.roots, headerDir: req.headers["x-mcp-client-dir"], env: process.env, cwd: APP_ROOT });
          workingDir = ws.dir || null;
        } catch (_) {
          workingDir = null;
        }
      }
      mcpHttpSessions.set(sid, { workingDir, createdAt: Date.now() });
      while (mcpHttpSessions.size > MCP_HTTP_SESSION_CAP) {
        mcpHttpSessions.delete(mcpHttpSessions.keys().next().value);
      }
      newSessionId = sid;
      const initResult = buildInitializeResult({ requestedVersion: requested, workspace: workingDir ? { dir: workingDir } : undefined });
      negotiatedVersion = initResult.protocolVersion;
      results.push(reply(initResult));
    } else if (call.method === "ping") {
      results.push(reply({}));
    } else if (call.method === "tools/list") {
      results.push(reply({ tools: mcpToolsList() }));
    } else if (call.method === "tools/call") {
      const name = call.params && typeof call.params.name === "string" ? call.params.name : "";
      const args = call.params && typeof call.params.arguments === "object" && call.params.arguments ? call.params.arguments : {};
      const session = mcpHttpSessions.get(sessionId);
      const r = await executeWsMcpTool(session ? session.workingDir : null, name, args);
      if (r.error) {
        results.push(reply({ content: [{ type: "text", text: "error: " + r.error }], isError: true }));
      } else {
        results.push(reply({ content: r.content || [] }));
      }
    } else {
      results.push(fail(-32601, "Method not found: " + call.method));
    }
  }
  // Notifications only: 202, no body (a notification is not a request).
  if (results.length === 0) {
    res.writeHead(202);
    res.end();
    return;
  }
  // The session id rides the response header so the client can send it
  // back on the next call (header, not body — the MCP convention).
  if (newSessionId) res.setHeader("mcp-session-id", newSessionId);
  if (negotiatedVersion) res.setHeader("mcp-protocol-version", negotiatedVersion);
  sendJson(res, 200, isBatch ? results : results[0]);
}

function readBody(req) {
  return readRawBody(req).then((raw) => {
    try {
      return JSON.parse(raw || "{}");
    } catch (e) {
      throw new Error("invalid-json");
    }
  });
}

// Phase AR (audit D-07): buildTrustHeaders had no production caller, so
// the trust headers never reached the wire. Every response now carries
// the safe subset: HSTS, nosniff, version, server identity. No header
// here names the owner — X-Powered-By / X-System-Identity from
// modules/system-identity.js stay unwired on purpose (they would expose
// the owner's name on public responses; that needs the user's decision).
// The version info comes from the single source of truth, VERSION
// (package.json); this project has no separate build pipeline, so the
// version is the build identifier. A failure here never breaks a
// response — the two static headers still go out.
function trustHeaders() {
  try {
    return buildTrustHeaders({ server: VERSION, api: "v1", build: VERSION });
  } catch (_) {
    return { "strict-transport-security": HSTS_VALUE, "x-content-type-options": "nosniff" };
  }
}

function sendJson(res, status, obj) {
  let body = JSON.stringify(obj);
  let sendStatus = status;
  // Defense in depth (gap: L7): the client-trust leak check runs on every
  // error response. An error body must never hold an internal path, a bind
  // address or a DB filename. Phase AP (audit D-06): a hit used to be
  // only console.warned while the leaking body was still sent — a warn
  // is not a defense. The leaking parts are now scrubbed in place, so
  // the response stays usable (same status, same shape) while the
  // internal detail never reaches the wire. Scrub-then-recheck is the
  // fail-closed layer: if anything still matches after the scrub, the
  // body is replaced by a generic 500. The first version of this fix
  // replaced every leaking body with 500 outright — that broke a real
  // contract (a dead provider endpoint must answer 502, test-phase-y),
  // so scrub-first is the correction, not a weakening.
  if (status >= 400) {
    const leak = hasLeak(body);
    if (leak) {
      console.warn("[LEAK] error response matches " + leak + ": " + body.slice(0, 200));
      body = scrubLeak(body);
      if (hasLeak(body)) {
        body = JSON.stringify({ error: "internal-error" });
        sendStatus = 500;
      }
    }
  }
  res.writeHead(sendStatus, { ...trustHeaders(), "content-type": "application/json", "content-length": Buffer.byteLength(body) });
  res.end(body);
}

// Phase AA: git-sync failures that are the operator's config (or a
// request the server cannot fulfil), not the remote's fault — those
// answer 400. Every other sync failure is the remote's fault and
// answers 502. The module never returns a URL or a path, so neither
// status can leak one.
const GIT_SYNC_CONFIG_REASONS = new Set([
  "no-url-configured",
  "nothing-selected",
  "invalid-url",
  "invalid-url-scheme",
  "private-url-rejected",
  "unresolvable-host",
  "personas-remote-unsupported",
]);

// Phase AY: login rate limiter (bounds from the env SSOT). Built
// lazily so an embedded handler without boot still limits.
function loginLimiter() {
  if (!state.loginLimiter) {
    state.loginLimiter = createLoginLimiter({
      max: Number(process.env.LOGIN_RATE_LIMIT_MAX || DEFAULTS.LOGIN_RATE_LIMIT_MAX),
      windowMs: Number(process.env.LOGIN_RATE_WINDOW_MS || DEFAULTS.LOGIN_RATE_WINDOW_MS),
    });
  }
  return state.loginLimiter;
}

function roleRedirect(role) {
  return role === "admin" ? "/admin" : "/chat";
}

function publicAuthUser(u) {
  return {
    id: u.id, name: u.name, email: u.email || null, role: u.role,
    mustChangePassword: !!u.mustChangePassword,
  };
}

// ── Phase AY: per-user chat conversations (server-side) ──────────
// chat_conversations + chat_messages (db-schema.sql). A conversation
// belongs to exactly one user; every read/write is scoped by that
// user id (admins use the /api/admin/conversations routes). Another
// user's conversation looks exactly like a missing one (404).
function conversationRow(r, messageCount) {
  return {
    id: r.id, userId: r.user_id, title: r.title || "",
    model: r.model || "", createdAt: r.created_at, updatedAt: r.updated_at,
    messageCount: messageCount === undefined ? undefined : messageCount,
  };
}

function ownConversation(userId, id) {
  if (!state.db || !id) return null;
  try {
    return state.db.prepare(
      "SELECT * FROM chat_conversations WHERE id = ? AND user_id = ?",
    ).get(String(id), String(userId)) || null;
  } catch (_) {
    return null;
  }
}

function conversationMessages(id) {
  return state.db.prepare(
    "SELECT role, content, created_at FROM chat_messages WHERE conversation_id = ? ORDER BY id ASC",
  ).all(String(id)).map((m) => ({ role: m.role, content: m.content, createdAt: m.created_at }));
}

function cleanChatMessages(messages) {
  const limit = sizeLimit("CHAT_MESSAGE_LIMIT");
  const out = [];
  for (const m of Array.isArray(messages) ? messages : []) {
    if (!m || (m.role !== "user" && m.role !== "assistant" && m.role !== "system")) continue;
    const content = typeof m.content === "string" ? m.content : messageText(m);
    if (!content) continue;
    out.push({ role: m.role, content: content.slice(0, 20000) });
    if (out.length >= limit) break;
  }
  return out;
}

// ── Phase AZ: per-user chat client state (DB-backed, no localStorage) ──
// chat_user_state (db-schema.sql) stores each key the chat page used to
// keep in localStorage. Every read/write is scoped to the authenticated
// user; a missing row is never seeded and an existing row is only
// replaced by that key's own write (never by boot or another user).
const CHAT_STATE_KEY_RE = /^[A-Za-z0-9_.:-]{1,120}$/;
const CHAT_STATE_VALUE_MAX = 8000000;

function ensureChatUserStateTable() {
  try {
    state.db.exec(
      "CREATE TABLE IF NOT EXISTS chat_user_state (" +
      "user_id TEXT NOT NULL, key TEXT NOT NULL, value TEXT NOT NULL DEFAULT '', " +
      "updated_at INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (user_id, key))",
    );
  } catch (_) {}
}

function listChatState(userId) {
  ensureChatUserStateTable();
  const out = {};
  try {
    for (const row of state.db.prepare(
      "SELECT key, value FROM chat_user_state WHERE user_id = ? ORDER BY key ASC",
    ).all(String(userId))) {
      out[row.key] = row.value;
    }
  } catch (_) {}
  return out;
}

function saveChatState(userId, key, value) {
  ensureChatUserStateTable();
  const k = typeof key === "string" ? key.trim() : "";
  if (!CHAT_STATE_KEY_RE.test(k)) return { ok: false, error: "invalid-state-key" };
  try {
    if (value === null || value === undefined) {
      state.db.prepare(
        "DELETE FROM chat_user_state WHERE user_id = ? AND key = ?",
      ).run(String(userId), k);
      return { ok: true, deleted: true };
    }
    const v = String(value);
    if (v.length > CHAT_STATE_VALUE_MAX) return { ok: false, error: "state-value-too-large" };
    state.db.prepare(
      "INSERT INTO chat_user_state (user_id, key, value, updated_at) VALUES (?, ?, ?, ?) " +
      "ON CONFLICT(user_id, key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at",
    ).run(String(userId), k, v, Date.now());
    return { ok: true };
  } catch (_) {
    return { ok: false, error: "state-write-failed" };
  }
}

function clearChatStateRows(userId) {
  ensureChatUserStateTable();
  try {
    state.db.prepare("DELETE FROM chat_user_state WHERE user_id = ?").run(String(userId));
  } catch (_) {}
}

function saveConversation(userId, id, title, model, messages) {
  const nowMs = Date.now();
  const existing = ownConversation(userId, id);
  if (!existing) {
    const clash = state.db.prepare("SELECT user_id FROM chat_conversations WHERE id = ?").get(String(id));
    if (clash) return { ok: false, reason: "conversation-not-found" };
    state.db.prepare(
      "INSERT INTO chat_conversations (id, user_id, title, model, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)",
    ).run(String(id), String(userId), String(title || "").slice(0, 200), String(model || "").slice(0, 200), nowMs, nowMs);
  } else {
    state.db.prepare(
      "UPDATE chat_conversations SET title = ?, model = ?, updated_at = ? WHERE id = ? AND user_id = ?",
    ).run(
      title === undefined ? existing.title : String(title || "").slice(0, 200),
      model === undefined ? existing.model : String(model || "").slice(0, 200),
      nowMs, String(id), String(userId),
    );
  }
  if (messages !== undefined) {
    const clean = cleanChatMessages(messages);
    state.db.prepare("DELETE FROM chat_messages WHERE conversation_id = ?").run(String(id));
    const insert = state.db.prepare(
      "INSERT INTO chat_messages (conversation_id, role, content, created_at) VALUES (?, ?, ?, ?)",
    );
    for (const m of clean) insert.run(String(id), m.role, m.content, nowMs);
  }
  const row = ownConversation(userId, id);
  return { ok: true, conversation: conversationRow(row, conversationMessages(id).length) };
}

// Auto-persist one chat turn when the client sends conversation_id
// (the web chat page does): the user's last message + the answer are
// appended to that user's conversation, creating it on first use.
// Best-effort — persistence must never break a chat reply.
function persistChatTurn(user, body, answer) {
  try {
    if (!user || !body || typeof body.conversation_id !== "string" || !body.conversation_id.trim()) return;
    const id = body.conversation_id.trim().slice(0, 128);
    const input = lastUserInput(body.messages);
    if (!input && !answer) return;
    const existing = ownConversation(user.id, id);
    if (!existing) {
      const clash = state.db.prepare("SELECT user_id FROM chat_conversations WHERE id = ?").get(id);
      if (clash) return; // another user's id — never touch it
      const nowMs = Date.now();
      state.db.prepare(
        "INSERT INTO chat_conversations (id, user_id, title, model, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)",
      ).run(id, String(user.id), String(input || "New chat").slice(0, 80),
        typeof body.model === "string" ? body.model.slice(0, 200) : "", nowMs, nowMs);
    }
    const insert = state.db.prepare(
      "INSERT INTO chat_messages (conversation_id, role, content, created_at) VALUES (?, ?, ?, ?)",
    );
    const nowMs = Date.now();
    if (input) insert.run(id, "user", String(input).slice(0, 20000), nowMs);
    if (answer) insert.run(id, "assistant", String(answer).slice(0, 20000), nowMs);
    state.db.prepare("UPDATE chat_conversations SET updated_at = ? WHERE id = ?").run(nowMs, id);
  } catch (e) {
    console.warn("[CHAT] conversation persist failed: " + (e && e.message ? e.message : String(e)));
  }
}

function createHttpHandler() {
  return (req, res) => {
    (async () => {
      const url = new URL(req.url || "/", "http://127.0.0.1");
      // Phase AD (#62): narrow CORS — an explicit origin allowlist, never
      // "*" and never reflect-any-origin. Auth is the boundary, not Origin:
      // an allowed origin still needs a key/session (the 401 below). The
      // preflight (OPTIONS) carries no auth by design, so it is answered
      // here, before the auth check — the real request is still gated.
      // Vary: Origin is always set; a refused origin gets no CORS header
      // at all (and a server-side WARN), never an error that leaks config.
      // No Access-Control-Allow-Credentials: auth here is header-based,
      // no cookie auth is wired. This runs before every route, so JSON
      // (sendJson), SSE and 401 responses all carry the same headers.
      const cors = state.cors || DEFAULT_CORS;
      const reqOrigin = req.headers.origin;
      const corsOrigin = reqOrigin ? cors.getCorsOrigin(reqOrigin, req) : "";
      res.setHeader("Vary", "Origin");
      if (corsOrigin) {
        res.setHeader("Access-Control-Allow-Origin", corsOrigin);
      } else if (reqOrigin) {
        cors.logRefused(req, "cors");
      }
      if (req.method === "OPTIONS") {
        if (corsOrigin) {
          res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS, PUT, DELETE");
          res.setHeader("Access-Control-Allow-Headers", "Origin, X-Requested-With, Content-Type, Accept, Authorization, X-Session-Id, X-Verify-Token, X-Working-Dir, X-File-Name, X-Admin-Token, X-Api-Key");
          res.setHeader("Access-Control-Max-Age", "86400");
        }
        res.writeHead(204, trustHeaders());
        res.end();
        return;
      }
      // Public: liveness + discovery + the route that issues a session.
      // Everything else needs a Bearer session token or an x-api-key
      // header (Phase M). /api/admin/* additionally needs role "admin".
      // Phase AV: Meta webhook routes are public by necessity — Meta
      // calls them with no gateway key. GET verify is checked against
      // the stored verify_token; POST is checked by HMAC signature,
      // so "public" here means "Meta-authenticated", not open.
      const isPublic =
        (req.method === "GET" && (url.pathname === "/health" || url.pathname === "/" || url.pathname === "/chat" || url.pathname === "/admin" || url.pathname === "/client" || url.pathname === "/modules" || url.pathname === "/api/modules" || url.pathname === "/api/mcp-registry" || /^\/chat\/project\/[^/]+$/.test(url.pathname) || url.pathname.startsWith("/assets/"))) ||
        (req.method === "POST" && (url.pathname === "/api/auth/verify" || url.pathname === "/api/auth/login" || url.pathname === "/api/auth/register" || url.pathname === "/api/modules/ask")) ||
        ((req.method === "GET" || req.method === "POST") &&
          (url.pathname === "/api/connectors/messenger/webhook" || url.pathname === "/api/connectors/whatsapp/webhook"));
      const isConnect = req.method === "POST" && url.pathname === "/api/connect";
      let user = null;
      if (!isPublic && !isConnect) {
        const authed = state.auth.authenticate(req.headers);
        if (!authed.ok) {
          sendJson(res, 401, { error: "unauthorized", reason: authed.reason });
          return;
        }
        user = authed.user;
      }
      const requireAdmin = () => {
        if (!user || user.role !== "admin") {
          sendJson(res, 403, { error: "forbidden", reason: "admin-role-required" });
          return false;
        }
        return true;
      };
      const bodyOr400 = async () => {
        try {
          return await readBody(req);
        } catch (e) {
          sendJson(res, 400, { error: e.message });
          return null;
        }
      };

      // ── Phase AP (D-04): gateway-owned DB mutation routes live in
      // lib/admin-routes.js (GET/POST /api/admin/agents, DELETE
      // /api/admin/agents/:id, POST /api/admin/models). The module
      // carries its own admin check; the ctx below supplies only what
      // api.js owns — auth, DB, the live agent list, the disabled-model
      // set. A non-matching path returns false and the chain continues.
      if (adminRoutes.isRoutingRoute(url.pathname, req.method)) {
        const adminCtx = {
          readBody: readRawBody,
          jsonResponse: (r, status, obj) => sendJson(r, status, obj),
          adminAuthorized: (r) => {
            const a = state.auth.authenticate(r.headers);
            return !!(a.ok && a.user && a.user.role === "admin");
          },
          db: state.db,
          agents: [],
          refreshAgents: async () => {
            const loaded = loadAgentsSafe();
            if (!loaded.error) adminCtx.agents = loaded.agents;
          },
          DISABLED_MODELS: adminDisabledModels,
          refreshServed: () => refreshServed(),
          log: (level, event, fields) => console.log("[" + level + "] " + event + " " + JSON.stringify(fields || {})),
          // Phase AV: connector admin hooks — the facebook-ads MCP
          // child is spawned/stopped with the DB-stored token (see
          // lib/connectors/index.js). Other connectors need no process.
          onConnectorConnected: async (name) => {
            if (name === "facebook-ads") await connectors.startAdsMcp(state.db, state.mcpRegistry, APP_ROOT);
          },
          onConnectorDisconnected: async (name) => {
            if (name === "facebook-ads") await connectors.stopAdsMcp(state.mcpRegistry);
          },
        };
        if (await adminRoutes.handle(adminCtx, req, res, url.pathname, req.method)) return;
      }

      // ── Phase AW: registration (public request + admin decision) ─
      // POST /api/auth/register is public by necessity (nobody can
      // register without a key yet) and rate-limited inside the
      // module; the admin list/approve/reject routes check admin
      // themselves. The ctx supplies createUser from Phase M auth.
      if (registration.isRoutingRoute(url.pathname, req.method)) {
        const regCtx = {
          readBody: readRawBody,
          jsonResponse: (r, status, obj) => sendJson(r, status, obj),
          adminAuthorized: (r) => {
            const a = state.auth.authenticate(r.headers);
            return !!(a.ok && a.user && a.user.role === "admin");
          },
          adminId: (r) => {
            const a = state.auth.authenticate(r.headers);
            return a.ok && a.user ? a.user.id : "";
          },
          createUser: (input) => state.auth.createUser(input),
          db: state.db,
          log: (level, event, fields) => console.log("[" + level + "] " + event + " " + JSON.stringify(fields || {})),
        };
        if (await registration.handle(regCtx, req, res, url.pathname, req.method)) return;
      }

      // ── Phase AW: user connector routes ──────────────────────
      // POST/GET/DELETE /api/connectors/:name/* for a user to manage
      // ONLY their own connections. The gate already authenticated
      // the caller, so user is set; the module scopes every row by
      // that id. Webhook and /call routes are owned elsewhere and
      // are excluded by the module's own gate.
      if (connectors.user.isRoutingRoute(url.pathname, req.method)) {
        const userCtx = {
          readBody: readRawBody,
          jsonResponse: (r, status, obj) => sendJson(r, status, obj),
          db: state.db,
          user,
          log: (level, event, fields) => console.log("[" + level + "] " + event + " " + JSON.stringify(fields || {})),
        };
        if (await connectors.user.handle(userCtx, req, res, url.pathname, req.method)) return;
      }

      // ── Phase AW: frontend pages ─────────────────────────────
      // GET /chat and GET /admin serve the thin HTML shells in
      // public/. Both are public (no secrets live in the HTML);
      // every API call the pages make carries its own auth. Only
      // these fixed filenames are ever served — no path input
      // reaches the filesystem, so there is no traversal.
      // Phase AX: GET /chat/project/:id serves the same chat page;
      // the project id is read from the URL by the page itself.
      const projectMatch = /^\/chat\/project\/([^/]+)$/.exec(url.pathname);
      const PAGE_FILES = { "/admin": "admin.html", "/client": "client.html", "/modules": "modules.html" };
      if (req.method === "GET" && (url.pathname === "/chat" || url.pathname === "/admin" || url.pathname === "/client" || url.pathname === "/modules" || projectMatch)) {
        try {
          const html = fs.readFileSync(path.join(APP_ROOT, "public", PAGE_FILES[url.pathname] || "chat.html"), "utf8");
          res.writeHead(200, { ...trustHeaders(), "Content-Type": "text/html; charset=utf-8" });
          res.end(html);
        } catch (_) {
          sendJson(res, 404, { error: "page-not-found" });
        }
        return;
      }

      // ── Phase AX: session data export ────────────────────────
      // GET /api/chat/export returns the signed-in user's OWN
      // server-side rows only. Two session stores exist and both are
      // returned, clearly named: `sessions` are the login sessions
      // (auth `sessions` table — token-free: no token value ever
      // leaves, only created/expires/revoked/active), and
      // `connectSessions` are the /api/connect working sessions
      // (stripped + model-aliased, same shape as GET /api/sessions).
      // Also included: the agent-memory rows of those connect
      // sessions, and the user's connector public statuses (secrets
      // never leave). Threads, projects and chat messages live in
      // the browser's localStorage — the gateway keeps no such rows
      // — so the Sessions tab exports those locally instead. No
      // tokens, hashes or API keys are ever included.
      if (req.method === "GET" && url.pathname === "/api/chat/export") {
        const isAdmin = user && user.role === "admin";
        const nowMs = Date.now();
        let sessions = [];
        try {
          const rows = isAdmin
            ? state.db.prepare("SELECT user_id, created_at, expires_at, revoked FROM sessions ORDER BY created_at DESC LIMIT 200").all()
            : state.db.prepare("SELECT user_id, created_at, expires_at, revoked FROM sessions WHERE user_id = ? ORDER BY created_at DESC LIMIT 100").all(user.id);
          sessions = rows.map((r) => ({
            userId: r.user_id,
            createdAt: r.created_at,
            expiresAt: r.expires_at,
            revoked: r.revoked === 1,
            active: r.revoked !== 1 && r.expires_at > nowMs,
          }));
        } catch (_) {
          sessions = [];
        }
        const mine = state.sessions.readSessions().filter((s) => isAdmin || s.client_id === user.id);
        const connectSessions = mine.map((s) => {
          const out = stripSession(s);
          if (out.model) {
            const alias = modelAlias(out.model);
            if (alias) out.model = alias;
            else delete out.model;
          }
          return out;
        });
        let agentMemory = [];
        try {
          const ids = connectSessions.map((s) => s.id).filter(Boolean);
          if (ids.length) {
            const rows = state.db
              .prepare(`SELECT agent_id, session_id, project_dir, created_at, updated_at, entries FROM agent_memory WHERE session_id IN (${ids.map(() => "?").join(",")}) ORDER BY updated_at DESC LIMIT 50`)
              .all(...ids);
            agentMemory = rows.map((r) => {
              let entries = [];
              try { entries = JSON.parse(r.entries || "[]"); } catch (_) { entries = []; }
              return { agentId: r.agent_id, sessionId: r.session_id, projectDir: r.project_dir, createdAt: r.created_at, updatedAt: r.updated_at, entries };
            });
          }
        } catch (_) {
          agentMemory = [];
        }
        let connectorsOut = [];
        try {
          connectorsOut = connectors.store.listUserStatuses(state.db, user.id);
        } catch (_) {
          connectorsOut = [];
        }
        sendJson(res, 200, {
          ok: true,
          exportedAt: new Date().toISOString(),
          user: { id: user.id, name: user.name, role: user.role },
          sessions,
          connectSessions,
          agentMemory,
          connectors: connectorsOut,
        });
        return;
      }

      // ── Phase AY: per-user chat conversations ─────────────────
      // Server-side threads, scoped to the caller. The chat page
      // syncs its threads here (PUT replaces the message list) and
      // restores them on load; /v1/chat/completions also appends a
      // turn when conversation_id is sent (persistChatTurn).
      if (url.pathname === "/api/chat/conversations" && (req.method === "GET" || req.method === "POST")) {
        if (req.method === "GET") {
          const limit = sizeLimit("CHAT_CONVERSATION_LIMIT");
          const rows = state.db.prepare(
            "SELECT c.*, (SELECT COUNT(*) FROM chat_messages m WHERE m.conversation_id = c.id) AS n " +
            "FROM chat_conversations c WHERE c.user_id = ? ORDER BY c.updated_at DESC LIMIT ?",
          ).all(String(user.id), limit);
          sendJson(res, 200, { ok: true, conversations: rows.map((r) => conversationRow(r, r.n)) });
          return;
        }
        const body = await bodyOr400();
        if (body === null) return;
        const id = typeof body.id === "string" && body.id.trim()
          ? body.id.trim().slice(0, 128)
          : "conv_" + crypto.randomBytes(8).toString("hex");
        const saved = saveConversation(user.id, id, body.title, body.model, body.messages);
        if (!saved.ok) {
          sendJson(res, 404, { error: saved.reason });
          return;
        }
        sendJson(res, 201, { ok: true, conversation: saved.conversation });
        return;
      }
      const convMatch = /^\/api\/chat\/conversations\/([^/]+)$/.exec(url.pathname);
      if (convMatch && (req.method === "GET" || req.method === "PUT" || req.method === "DELETE")) {
        const id = decodeURIComponent(convMatch[1]);
        const row = ownConversation(user.id, id);
        if (!row) {
          sendJson(res, 404, { error: "conversation-not-found" });
          return;
        }
        if (req.method === "GET") {
          const messages = conversationMessages(id);
          sendJson(res, 200, { ok: true, conversation: conversationRow(row, messages.length), messages });
          return;
        }
        if (req.method === "DELETE") {
          state.db.prepare("DELETE FROM chat_messages WHERE conversation_id = ?").run(id);
          state.db.prepare("DELETE FROM chat_conversations WHERE id = ? AND user_id = ?").run(id, String(user.id));
          sendJson(res, 200, { ok: true });
          return;
        }
        const body = await bodyOr400();
        if (body === null) return;
        const saved = saveConversation(user.id, id, body.title, body.model, body.messages);
        if (!saved.ok) {
          sendJson(res, 404, { error: saved.reason });
          return;
        }
        sendJson(res, 200, { ok: true, conversation: saved.conversation });
        return;
      }
      const convMsgMatch = /^\/api\/chat\/conversations\/([^/]+)\/messages$/.exec(url.pathname);
      if (convMsgMatch && req.method === "POST") {
        const id = decodeURIComponent(convMsgMatch[1]);
        if (!ownConversation(user.id, id)) {
          sendJson(res, 404, { error: "conversation-not-found" });
          return;
        }
        const body = await bodyOr400();
        if (body === null) return;
        const clean = cleanChatMessages([body]);
        if (!clean.length) {
          sendJson(res, 400, { error: "role and content are required" });
          return;
        }
        const nowMs = Date.now();
        state.db.prepare(
          "INSERT INTO chat_messages (conversation_id, role, content, created_at) VALUES (?, ?, ?, ?)",
        ).run(id, clean[0].role, clean[0].content, nowMs);
        state.db.prepare("UPDATE chat_conversations SET updated_at = ? WHERE id = ?").run(nowMs, id);
        sendJson(res, 201, { ok: true });
        return;
      }

      // ── Phase AZ: per-user chat client state (DB-backed) ──────
      // The chat page keeps no localStorage: its state rows live in
      // chat_user_state, scoped by the authenticated user. GET returns
      // only the caller's rows; PUT upserts the one key sent (null
      // deletes it); DELETE clears the caller's rows (cache wipe).
      if (url.pathname === "/api/chat/state" && (req.method === "GET" || req.method === "PUT" || req.method === "DELETE")) {
        if (req.method === "GET") {
          sendJson(res, 200, { ok: true, state: listChatState(user.id) });
          return;
        }
        if (req.method === "DELETE") {
          clearChatStateRows(user.id);
          sendJson(res, 200, { ok: true });
          return;
        }
        const body = await bodyOr400();
        if (body === null) return;
        if (!body || typeof body.key !== "string" || !body.key) {
          sendJson(res, 400, { error: "key-required" });
          return;
        }
        const saved = saveChatState(user.id, body.key, body.value === undefined ? null : body.value);
        if (!saved.ok) {
          sendJson(res, 400, { error: saved.error });
          return;
        }
        sendJson(res, 200, { ok: true });
        return;
      }

      // ── Phase AV: dual-route connectors ──────────────────────
      // Webhook routes (public — Meta-authenticated, see the gate
      // above). GET verifies hub.challenge against the stored
      // verify_token; POST verifies X-Hub-Signature-256 against the
      // stored appSecret and stores inbound events only.
      if (url.pathname === "/api/connectors/messenger/webhook" || url.pathname === "/api/connectors/whatsapp/webhook") {
        const connector = url.pathname.includes("/messenger/") ? "messenger" : "whatsapp";
        if (req.method === "GET") {
          const r = connectors.webhooks.verifyChallenge(state.db, connector, Object.fromEntries(url.searchParams.entries()));
          if (r.challenge !== undefined) {
            res.writeHead(r.status, { "Content-Type": "text/plain" });
            res.end(r.challenge);
          } else {
            sendJson(res, r.status, r.body);
          }
          return;
        }
        if (req.method === "POST") {
          let raw;
          try {
            raw = await readRawBodyBuffer(req);
          } catch (e) {
            sendJson(res, 400, { error: e && e.message === "body-too-large" ? "body-too-large" : "read-failed" });
            return;
          }
          const r = connectors.webhooks.receiveWebhook(state.db, connector, raw, req.headers["x-hub-signature-256"]);
          sendJson(res, r.status, r.body);
          return;
        }
      }

      // The ONE customer endpoint: POST /api/connectors/:connector/call
      // with {userId, action, params}. A non-admin may only use their
      // OWN userId; an admin may call for any userId. The gateway
      // holds the admin-configured connections and does the work —
      // the customer stores no key and connects no API on their site.
      if (req.method === "POST" && url.pathname.startsWith("/api/connectors/") && url.pathname.endsWith("/call")) {
        const connector = decodeURIComponent(url.pathname.slice("/api/connectors/".length, -"/call".length));
        const body = await bodyOr400();
        if (body === null) return;
        if (!body || typeof body !== "object" || Array.isArray(body)) {
          sendJson(res, 400, { error: "body-required" });
          return;
        }
        if (typeof body.userId !== "string" || body.userId.trim() === "") {
          sendJson(res, 400, { error: "userId-required", reason: "call needs userId" });
          return;
        }
        if (!user || (user.role !== "admin" && user.id !== body.userId)) {
          sendJson(res, 403, { error: "forbidden", reason: "userId-mismatch" });
          return;
        }
        const r = await connectors.actions.executeCustomerAction(state.db, {
          connector,
          action: body.action,
          params: body.params,
          userId: body.userId,
        });
        sendJson(res, r.status, r.body);
        return;
      }

      if (req.method === "GET" && url.pathname === "/health") {
        // Public: the provider health report here is the PUBLIC form —
        // lastError is provider-controlled text and never leaves the
        // server (gap: H3). Admins see the full form at /api/admin/rate-limits.
        sendJson(res, 200, {
          ok: true, healthy: true, version: VERSION, port: state.port,
          servedModels: state.served.length, agents: state.pool.length,
          providers: state.health.publicHealthReport().providers,
        });
        return;
      }
      // ── Static frontend assets ───────────────────────────────
      // GET /assets/<file> serves public/assets. Only a basename
      // matching [A-Za-z0-9._-] is accepted, so request input never
      // reaches a directory outside public/assets.
      if (req.method === "GET" && url.pathname.startsWith("/assets/")) {
        const name = url.pathname.slice("/assets/".length);
        if (!/^[A-Za-z0-9._-]+$/.test(name)) {
          sendJson(res, 404, { error: "asset-not-found" });
          return;
        }
        try {
          const file = fs.readFileSync(path.join(APP_ROOT, "public", "assets", name));
          const ext = path.extname(name).toLowerCase();
          const contentType =
            ext === ".css" ? "text/css; charset=utf-8" :
            ext === ".js" ? "text/javascript; charset=utf-8" :
            ext === ".json" ? "application/json; charset=utf-8" :
            ext === ".svg" ? "image/svg+xml" :
            "application/octet-stream";
          res.writeHead(200, {
            ...trustHeaders(),
            "Content-Type": contentType,
            "Cache-Control": "public, max-age=3600",
          });
          res.end(file);
        } catch (_) {
          sendJson(res, 404, { error: "asset-not-found" });
        }
        return;
      }

      if (req.method === "GET" && url.pathname === "/") {
        // Phase AX: the home page. Browsers (Accept: text/html) get
        // the landing page; API callers (application/json, curl's
        // default */*, ...) keep the existing JSON index. The JSON
        // contract is unchanged — only the representation is
        // negotiated on Accept.
        const accept = String(req.headers.accept || "");
        if (accept.includes("text/html")) {
          try {
            const html = fs.readFileSync(path.join(APP_ROOT, "public", "index.html"), "utf8");
            res.writeHead(200, { ...trustHeaders(), "Content-Type": "text/html; charset=utf-8" });
            res.end(html);
          } catch (_) {
            sendJson(res, 404, { error: "page-not-found" });
          }
          return;
        }
        sendJson(res, 200, {
          ok: true, server: "ZombieCoder", version: VERSION,
          endpoints: [
            "GET /health", "GET /api/version",
            "GET / (home page, text/html)", "GET /chat", "GET /chat/project/:id", "GET /admin", "GET /client", "GET /modules",
            "GET /api/modules", "POST /api/modules/ask", "GET /api/mcp-registry",
            "GET /api/chat/export",
            "GET /v1/models", "GET /api/v0/models", "GET /api/v1/models",
            "POST /v1/chat/completions", "POST /v1/completions", "POST /v1/embeddings",
            "POST /v1/audio/transcriptions", "POST /v1/audio/speech", "POST /v1/video/generations",
            "GET /api/admin/services", "POST /api/admin/services/:service/models", "DELETE /api/admin/services/:service/models",
            "POST /mcp", "POST /api/chat/upload",
            "POST /v1/mission", "POST /api/mission",
            "POST /api/connectors/:connector/call",
            "GET /api/connectors", "POST /api/connectors/:name/connect", "GET /api/connectors/:name", "DELETE /api/connectors/:name/disconnect",
            "GET /api/connectors/messenger/webhook", "POST /api/connectors/messenger/webhook",
            "GET /api/connectors/whatsapp/webhook", "POST /api/connectors/whatsapp/webhook",
            "GET /api/admin/connectors (admin only)", "POST /api/admin/connectors/:name/connect (admin only)",
            "GET /api/admin/connectors/:name (admin only)", "DELETE /api/admin/connectors/:name/disconnect (admin only)",
            "GET /api/admin/connectors/:name/events (admin only)",
            "POST /api/auth/verify", "POST /api/auth/login", "POST /api/auth/session", "POST /api/auth/logout", "POST /api/auth/change-password",
            "GET /api/chat/conversations", "POST /api/chat/conversations", "GET /api/chat/conversations/:id", "PUT /api/chat/conversations/:id", "DELETE /api/chat/conversations/:id", "POST /api/chat/conversations/:id/messages",
            "GET /api/chat/state", "PUT /api/chat/state", "DELETE /api/chat/state",
            "GET /api/admin/provider-models (admin only)", "POST /api/admin/models/test (admin only)", "GET /api/admin/connector-usage (admin only)", "GET /api/admin/sessions (admin only)", "GET /api/admin/conversations (admin only)", "GET /api/admin/conversations/:id (admin only)", "DELETE /api/admin/conversations/:id (admin only)",
            "POST /api/auth/register", "GET /api/admin/registrations (admin only)", "POST /api/admin/registrations/:id/approve (admin only)", "POST /api/admin/registrations/:id/reject (admin only)",
            "GET /api/admin/users", "POST /api/admin/users", "PUT /api/admin/users/:id (admin only)", "DELETE /api/admin/users/:id (admin only)",
            "GET /api/admin/models (admin only)", "POST /api/admin/models (admin only)",
            "GET /api/rate-limit", "POST /api/rate-limit/reset", "GET /api/admin/rate-limits",
            "GET /api/admin/stats", "GET /api/admin/tools", "POST /api/admin/tools",
            "GET /api/admin/providers", "POST /api/admin/providers", "DELETE /api/admin/providers/:id",
            "GET /api/system", "GET /identity", "GET /api/domain", "GET /status",
            "GET /api/agents", "GET /api/admin/agents-status",
            "GET /api/tools/manifest", "GET /api/normalize-list", "POST /api/normalize",
            "GET /api/sessions", "GET /api/sessions/search?q=<keyword>", "GET /api/sessions/{id}", "GET /api/clients",
            "GET /api/syllabus?project=<slug>", "GET /api/ssot?project=<slug>", "GET /api/memory?project=<slug>",
            "GET /api/events (SSE push, auth required)",
            "GET /api/transports (admin only)",
            "GET /api/pusher-config (admin only)",
            "GET /api/admin/session-log (admin only)",
            "GET /api/locks (admin only)",
            "GET /api/mcp-clients", "GET /api/mcp-remote", "GET /api/mcp-external",
            "POST /api/connect",
            "GET /api/admin/mcp-connections", "GET /api/config", "POST /api/config", "GET /api/config/origin (admin only)", "GET /api/config/mcp (admin only)", "GET /api/admin/ssot-status?project=<slug> (admin only)", "GET /api/verify-session",
            "POST /api/mcp-remote/add", "POST /api/mcp-remote/remove",
            "POST /api/admin/git-sync",
            "WebSocket / and /ws (upgrade, auth required)",
          ],
        });
        return;
      }
      if (req.method === "GET" && url.pathname === "/api/version") {
        sendJson(res, 200, { server: "ZombieCoder", version: VERSION, apiVersion: "v1" });
        return;
      }
      if (
        req.method === "GET" &&
        (url.pathname === "/v1/models" || url.pathname === "/api/v0/models" || url.pathname === "/api/v1/models")
      ) {
        // Clients see ALIASES only (gap: H1). The real name (models.name /
        // api_model) never leaves the server. The list is the agent roster:
        // every enabled agent whose model is an enabled chat model of an
        // enabled provider contributes one entry, because the alias is what
        // a client sends as `model`. Several aliases may share one real
        // model; the real name is never exposed.
        // Phase AQ (audit D-13): a disabled provider's models are NOT
        // listed — the query joins providers and requires both sides
        // enabled, exactly like refreshServed. The rows stay in the DB
        // (Phase AQ D-16); they are just not served and not listed.
        const rows = state.db
          .prepare(
            "SELECT a.alias AS alias, a.name AS agent_name, m.provider AS provider " +
            "FROM agents a " +
            "JOIN models m ON m.name = a.model " +
            "JOIN providers p ON p.id = m.provider " +
            "WHERE a.enabled = 1 AND a.alias IS NOT NULL " +
            "AND m.enabled = 1 AND p.enabled = 1 " +
            "AND (m.type = 'chat' OR m.type IS NULL) " +
            "ORDER BY a.priority ASC, a.name ASC",
          )
          .all();
        const seen = new Set();
        const data = [];
        for (const r of rows) {
          if (!r.alias || seen.has(r.alias)) continue;
          seen.add(r.alias);
          // The alias is the model id the client sees; the agent display
          // name travels beside it so the UI can label a model without
          // ever learning the provider's real model name.
          data.push({
            id: r.alias,
            object: "model",
            owned_by: r.provider,
            ...(r.agent_name ? { agent: r.agent_name } : {}),
          });
        }
        sendJson(res, 200, { object: "list", data });
        return;
      }
      if (req.method === "POST" && url.pathname === "/api/auth/verify") {
        const body = await bodyOr400();
        if (body === null) return;
        const checked = state.auth.verifyApiKey(body.api_key);
        if (!checked.ok) {
          sendJson(res, 401, { error: "unauthorized", reason: checked.reason });
          return;
        }
        const sess = state.auth.issueSession(checked.user.id);
        if (!sess.ok) {
          sendJson(res, 401, { error: "unauthorized", reason: sess.reason });
          return;
        }
        sendJson(res, 200, {
          ok: true,
          token: sess.token,
          expiresAt: sess.expiresAt,
          user: publicAuthUser(checked.user),
          redirect: roleRedirect(checked.user.role),
        });
        return;
      }
      // Phase AY: human email+password login, alongside the API key.
      // Rate-limited per ip+email (env SSOT bounds); one generic
      // failure reason; the response carries the role + redirect so
      // the home page sends admins to /admin and users to /chat.
      if (req.method === "POST" && url.pathname === "/api/auth/login") {
        const body = await bodyOr400();
        if (body === null) return;
        const email = typeof body.email === "string" ? body.email.trim().toLowerCase() : "";
        const password = typeof body.password === "string" ? body.password : "";
        if (!email || !password) {
          sendJson(res, 400, { error: "email and password are required" });
          return;
        }
        const ip = String(req.socket && req.socket.remoteAddress || "");
        const limitKey = ip + "|" + email;
        const gate = loginLimiter().check(limitKey);
        if (!gate.allowed) {
          res.setHeader("Retry-After", String(gate.retryAfterSec));
          sendJson(res, 429, { error: "too-many-login-attempts", retryAfterSec: gate.retryAfterSec });
          return;
        }
        const checked = state.auth.verifyPassword(email, password);
        if (!checked.ok) {
          loginLimiter().recordFailure(limitKey);
          sendJson(res, 401, { error: "unauthorized", reason: checked.reason });
          return;
        }
        loginLimiter().recordSuccess(limitKey);
        const sess = state.auth.issueSession(checked.user.id);
        if (!sess.ok) {
          sendJson(res, 401, { error: "unauthorized", reason: sess.reason });
          return;
        }
        sendJson(res, 200, {
          ok: true,
          token: sess.token,
          expiresAt: sess.expiresAt,
          user: publicAuthUser(checked.user),
          redirect: roleRedirect(checked.user.role),
        });
        return;
      }
      if (req.method === "POST" && url.pathname === "/api/auth/session") {
        sendJson(res, 200, {
          ok: true,
          user: publicAuthUser(user),
          redirect: roleRedirect(user.role),
        });
        return;
      }
      // Phase AY: change own password (clears the seeded-password
      // warning). Current password required when one is set.
      if (req.method === "POST" && url.pathname === "/api/auth/change-password") {
        const body = await bodyOr400();
        if (body === null) return;
        const me = state.auth.listUsers().find((u) => u.id === user.id);
        if (me && me.passwordSet) {
          const current = typeof body.currentPassword === "string" ? body.currentPassword : "";
          const checked = state.auth.verifyPassword(me.email || "", current);
          if (!checked.ok) {
            sendJson(res, 401, { error: "unauthorized", reason: "bad-credentials" });
            return;
          }
        }
        const changed = state.auth.setPassword(user.id, body.newPassword);
        if (!changed.ok) {
          sendJson(res, 400, { error: changed.reason });
          return;
        }
        sendJson(res, 200, { ok: true, user: publicAuthUser(changed.user) });
        return;
      }
      if (req.method === "POST" && url.pathname === "/api/auth/logout") {
        const creds = state.auth.readAuth(req.headers);
        if (creds.token) state.auth.revokeSession(creds.token);
        sendJson(res, 200, { ok: true });
        return;
      }
      if (req.method === "GET" && url.pathname === "/api/admin/users") {
        if (!requireAdmin()) return;
        sendJson(res, 200, { ok: true, users: state.auth.listUsers() });
        return;
      }
      if (req.method === "POST" && url.pathname === "/api/admin/users") {
        if (!requireAdmin()) return;
        const body = await bodyOr400();
        if (body === null) return;
        const created = state.auth.createUser({
          name: body.name, role: body.role,
          email: body.email, password: body.password,
        });
        if (!created.ok) {
          sendJson(res, created.reason === "email-taken" ? 409 : 400, { error: created.reason });
          return;
        }
        sendJson(res, 201, { ok: true, user: created.user, apiKey: created.apiKey });
        return;
      }
      const userIdMatch = /^\/api\/admin\/users\/([^/]+)$/.exec(url.pathname);
      if (userIdMatch && (req.method === "PUT" || req.method === "DELETE")) {
        if (!requireAdmin()) return;
        const id = decodeURIComponent(userIdMatch[1]);
        if (req.method === "DELETE") {
          const deleted = state.auth.deleteUser(id);
          if (!deleted.ok) {
            // Phase AP (audit D-05): refusing the last admin is a
            // conflict, not a missing user — 409, never 404.
            sendJson(res, deleted.reason === "last-admin" ? 409 : 404, { error: deleted.reason });
            return;
          }
          sendJson(res, 200, { ok: true });
          return;
        }
        const body = await bodyOr400();
        if (body === null) return;
        const updated = state.auth.updateUser(id, {
          name: body.name,
          email: body.email,
          role: body.role,
          enabled: body.enabled,
        });
        if (!updated.ok) {
          // Phase AP (audit D-05): last-admin is 409; a bad role is a
          // client error (400), not a missing user.
          const status = updated.reason === "last-admin" || updated.reason === "email-taken" ? 409
            : updated.reason === "bad-role" || updated.reason === "bad-email" ? 400 : 404;
          sendJson(res, status, { error: updated.reason });
          return;
        }
        // Phase AY: admin password reset rides the same PUT.
        if (body.password !== undefined) {
          const reset = state.auth.setPassword(id, body.password);
          if (!reset.ok) {
            sendJson(res, 400, { error: reset.reason });
            return;
          }
          sendJson(res, 200, { ok: true, user: reset.user });
          return;
        }
        sendJson(res, 200, { ok: true, user: updated.user });
        return;
      }
      // ── Phase AY: admin provider/model catalogue ──────────────
      // Every provider with its models, for the service-mapping,
      // agent-mapping and model-test dropdowns. Admin-only: real
      // model names appear here (mapping needs them) and nowhere
      // else — ordinary clients only ever see aliases.
      if (req.method === "GET" && url.pathname === "/api/admin/provider-models") {
        if (!requireAdmin()) return;
        const providers = state.db.prepare(
          "SELECT id, name, enabled, priority FROM providers ORDER BY priority ASC, id ASC",
        ).all();
        const models = state.db.prepare(
          "SELECT provider, name, api_model, enabled FROM models ORDER BY provider ASC, priority ASC, name ASC",
        ).all();
        const byProvider = new Map(providers.map((pr) => [pr.id, {
          id: pr.id, name: pr.name || pr.id, enabled: pr.enabled === 1, models: [],
        }]));
        for (const m of models) {
          if (!byProvider.has(m.provider)) {
            byProvider.set(m.provider, { id: m.provider, name: m.provider, enabled: false, models: [] });
          }
          byProvider.get(m.provider).models.push({
            provider: m.provider, model: m.name, apiModel: m.api_model || m.name,
            alias: modelAlias(m.name), enabled: m.enabled === 1,
          });
        }
        sendJson(res, 200, { ok: true, providers: Array.from(byProvider.values()) });
        return;
      }
      // Phase AY: per-model Test — one real provider chat call to
      // exactly that provider+model, honest result, alias-safe.
      if (req.method === "POST" && url.pathname === "/api/admin/models/test") {
        if (!requireAdmin()) return;
        const body = await bodyOr400();
        if (body === null) return;
        const provider = typeof body.provider === "string" ? body.provider.trim() : "";
        const model = typeof body.model === "string" ? body.model.trim() : "";
        if (!provider || !model) {
          sendJson(res, 400, { error: "provider and model are required" });
          return;
        }
        const row = state.db.prepare(
          "SELECT m.provider, m.name, m.api_model, m.enabled AS model_enabled, p.enabled AS provider_enabled " +
          "FROM models m JOIN providers p ON p.id = m.provider WHERE m.provider = ? AND m.name = ?",
        ).get(provider, model);
        if (!row) {
          sendJson(res, 404, { error: "model-not-found" });
          return;
        }
        const started = Date.now();
        let result;
        try {
          result = await chat({
            config: configForId(provider),
            model: row.name,
            apiModel: row.api_model || row.name,
            messages: [{ role: "user", content: "Reply with the single word OK." }],
            max_tokens: 16,
          });
        } catch (e) {
          result = { ok: false, error: e && e.message ? e.message : String(e) };
        }
        const ms = Date.now() - started;
        if (result && result.ok) {
          if (state.health) state.health.markSuccess(provider);
          sendJson(res, 200, {
            ok: true, provider, alias: modelAlias(row.name), ms,
            modelEnabled: row.model_enabled === 1, providerEnabled: row.provider_enabled === 1,
            answer: stripRealNames(String(result.content || "").slice(0, 500), realToAliasMap()),
          });
          return;
        }
        if (state.health) state.health.markFailure(provider, (result && result.error) || "provider-failed");
        sendJson(res, 200, {
          ok: false, provider, alias: modelAlias(row.name), ms,
          modelEnabled: row.model_enabled === 1, providerEnabled: row.provider_enabled === 1,
          error: publicReason((result && result.error) || "provider-failed"),
        });
        return;
      }
      // Phase AY: which users use which connector (configs + audit
      // counts). No credential material is selected, ever.
      if (req.method === "GET" && url.pathname === "/api/admin/connector-usage") {
        if (!requireAdmin()) return;
        let configs = [];
        let audit = [];
        try {
          configs = state.db.prepare(
            "SELECT c.name AS connector, c.user_id, c.connected, c.updated_at, u.name AS user_name, u.email AS user_email " +
            "FROM connector_configs c LEFT JOIN users u ON u.id = c.user_id ORDER BY c.name ASC, c.user_id ASC",
          ).all();
        } catch (_) { configs = []; }
        try {
          audit = state.db.prepare(
            "SELECT connector, user_id, COUNT(*) AS calls, MAX(created_at) AS last_at " +
            "FROM connector_audit_log GROUP BY connector, user_id ORDER BY connector ASC",
          ).all();
        } catch (_) { audit = []; }
        sendJson(res, 200, {
          ok: true,
          usage: configs.map((c) => ({
            connector: c.connector,
            scope: c.user_id === "" ? "shared" : "own",
            userId: c.user_id || null,
            userName: c.user_id === "" ? "admin (shared)" : (c.user_name || c.user_id),
            userEmail: c.user_email || null,
            connected: c.connected === 1,
            updatedAt: c.updated_at,
          })),
          audit: audit.map((a) => ({
            connector: a.connector, userId: a.user_id || null,
            calls: a.calls, lastAt: a.last_at,
          })),
        });
        return;
      }
      // Phase AY: admin session management — sessions grouped by
      // user (login sessions token-free, connect sessions stripped,
      // conversations with counts). Conversations are viewable and
      // deletable through the two routes below.
      if (req.method === "GET" && url.pathname === "/api/admin/sessions") {
        if (!requireAdmin()) return;
        const nowMs = Date.now();
        const users = state.auth.listUsers();
        const loginRows = state.db.prepare(
          "SELECT user_id, created_at, expires_at, revoked FROM sessions ORDER BY created_at DESC LIMIT 500",
        ).all();
        const convRows = state.db.prepare(
          "SELECT c.*, (SELECT COUNT(*) FROM chat_messages m WHERE m.conversation_id = c.id) AS n " +
          "FROM chat_conversations c ORDER BY c.updated_at DESC LIMIT 500",
        ).all();
        const connectSessions = state.sessions.readSessions().map((sess) => {
          const out = stripSession(sess);
          if (out.model) {
            const alias = modelAlias(out.model);
            if (alias) out.model = alias;
            else delete out.model;
          }
          return { ...out, clientId: sess.client_id || "" };
        });
        const grouped = users.map((u) => ({
          user: { id: u.id, name: u.name, email: u.email, role: u.role, enabled: u.enabled },
          loginSessions: loginRows.filter((r) => r.user_id === u.id).map((r) => ({
            createdAt: r.created_at, expiresAt: r.expires_at,
            revoked: r.revoked === 1, active: r.revoked !== 1 && r.expires_at > nowMs,
          })),
          connectSessions: connectSessions.filter((sess) => sess.clientId === u.id),
          conversations: convRows.filter((r) => r.user_id === u.id).map((r) => conversationRow(r, r.n)),
        }));
        sendJson(res, 200, { ok: true, users: grouped });
        return;
      }
      if (req.method === "GET" && url.pathname === "/api/admin/conversations") {
        if (!requireAdmin()) return;
        const userId = url.searchParams.get("userId") || "";
        const rows = userId
          ? state.db.prepare(
              "SELECT c.*, (SELECT COUNT(*) FROM chat_messages m WHERE m.conversation_id = c.id) AS n " +
              "FROM chat_conversations c WHERE c.user_id = ? ORDER BY c.updated_at DESC LIMIT 200",
            ).all(userId)
          : state.db.prepare(
              "SELECT c.*, (SELECT COUNT(*) FROM chat_messages m WHERE m.conversation_id = c.id) AS n " +
              "FROM chat_conversations c ORDER BY c.updated_at DESC LIMIT 200",
            ).all();
        sendJson(res, 200, { ok: true, conversations: rows.map((r) => conversationRow(r, r.n)) });
        return;
      }
      const adminConvMatch = /^\/api\/admin\/conversations\/([^/]+)$/.exec(url.pathname);
      if (adminConvMatch && (req.method === "GET" || req.method === "DELETE")) {
        if (!requireAdmin()) return;
        const id = decodeURIComponent(adminConvMatch[1]);
        const row = state.db.prepare("SELECT * FROM chat_conversations WHERE id = ?").get(id);
        if (!row) {
          sendJson(res, 404, { error: "conversation-not-found" });
          return;
        }
        if (req.method === "DELETE") {
          state.db.prepare("DELETE FROM chat_messages WHERE conversation_id = ?").run(id);
          state.db.prepare("DELETE FROM chat_conversations WHERE id = ?").run(id);
          sendJson(res, 200, { ok: true });
          return;
        }
        const messages = conversationMessages(id);
        sendJson(res, 200, { ok: true, conversation: conversationRow(row, messages.length), messages });
        return;
      }
      if (req.method === "GET" && url.pathname === "/api/rate-limit") {
        const report = state.health.publicHealthReport();
        sendJson(res, 200, {
          ok: true,
          at: report.at,
          providers: report.providers,
          rateLimits: state.health.rateLimitReport(),
        });
        return;
      }
      if (req.method === "POST" && url.pathname === "/api/rate-limit/reset") {
        if (!requireAdmin()) return;
        state.health.resetRateLimits();
        sendJson(res, 200, { ok: true });
        return;
      }
      if (req.method === "GET" && url.pathname === "/api/admin/rate-limits") {
        if (!requireAdmin()) return;
        const report = state.health.healthReport();
        sendJson(res, 200, {
          ok: true,
          at: report.at,
          providers: report.providers,
          rateLimits: state.health.rateLimitReport(),
        });
        return;
      }
      // ── Phase Q: usage tracking + admin observability (P1 gaps #22/#92/
      // #93/#95). #127 (GET /api/admin/rate-limits) was already wired in
      // Phase N — its gap row was stale, fixed in the gap check.
      if (req.method === "GET" && url.pathname === "/api/admin/stats") {
        if (!requireAdmin()) return;
        // Phase AO: the stats rows carry real model names
        // (model_stats keys + request_log.model). Alias them the
        // same way /api/admin/session-log does — a model with no
        // alias drops the field, never the row, so totals still
        // reconcile and no real name leaves the server.
        const stats = state.usage.getUsageStats();
        const aliasModelField = (rows) => (rows || []).map((row) => {
          const out = { ...row };
          const alias = modelAlias(row.model);
          if (alias) out.model = alias;
          else delete out.model;
          return out;
        });
        stats.models = aliasModelField(stats.models);
        stats.recentRequests = aliasModelField(stats.recentRequests);
        sendJson(res, 200, { ok: true, ...stats });
        return;
      }
      if (req.method === "GET" && url.pathname === "/api/admin/tools") {
        if (!requireAdmin()) return;
        const stats = state.usage.listToolStats();
        const byName = new Map(stats.map((s) => [s.tool, s]));
        const tools = BUILTIN_TOOLS.map((t) => {
          const s = byName.get(t.name) || { calls: 0, errors: 0, last_at: 0 };
          return {
            name: t.name,
            description: t.description,
            enabled: state.usage.isToolEnabled(t.name),
            calls: s.calls,
            errors: s.errors,
            last_at: s.last_at,
          };
        });
        // Tools that have stats but are not builtins (e.g. MCP tools).
        for (const s of stats) {
          if (!tools.some((t) => t.name === s.tool)) {
            tools.push({
              name: s.tool,
              description: "",
              enabled: state.usage.isToolEnabled(s.tool),
              calls: s.calls,
              errors: s.errors,
              last_at: s.last_at,
            });
          }
        }
        sendJson(res, 200, { ok: true, tools });
        return;
      }
      if (req.method === "POST" && url.pathname === "/api/admin/tools") {
        if (!requireAdmin()) return;
        const body = await bodyOr400();
        if (body === null) return;
        const tool = typeof body.tool === "string" ? body.tool.trim() : "";
        const enabled = body.enabled;
        if (!tool || typeof enabled !== "boolean") {
          sendJson(res, 400, { error: "tool and enabled (boolean) are required" });
          return;
        }
        // Only a known tool can be toggled (a typo would create a useless
        // override). Known = the builtins + the MCP tools the gateway sees.
        const known = new Set(BUILTIN_TOOLS.map((t) => t.name));
        for (const t of (state.mcpRegistry ? state.mcpRegistry.getAllTools() : [])) {
          for (const name of [t && t.name, t && t.fullName]) {
            if (typeof name === "string" && name) known.add(name);
          }
        }
        if (!known.has(tool)) {
          sendJson(res, 400, { error: "unknown-tool", tool });
          return;
        }
        const out = state.usage.setToolEnabled(tool, enabled);
        sendJson(res, 200, { ok: true, ...out });
        return;
      }
      // ── Phase Y: provider admin (gap #20, admin-only, Phase T style).
      // Provider routes live here directly in api.js; the agents/models
      // routes live in lib/admin-routes.js, mounted above (Phase AP,
      // audit D-04) — its provider blocks were removed in Phase Y, the
      // remaining routes take a small ctx api.js supplies. No "toggle"
      // action: out of scope for #20. Admin-only responses MAY list
      // upstream model ids (masking boundary, Phase Y doc); keys never
      // appear anywhere.
      if (req.method === "GET" && url.pathname === "/api/admin/providers") {
        if (!requireAdmin()) return;
        const listed = state.providerAdmin.listProviders();
        sendJson(res, 200, {
          ...listed,
          schema: {
            kinds: Array.from(PROVIDER_TYPES),
            transports: Array.from(PROVIDER_TRANSPORTS),
          },
        });
        return;
      }
      // Live runtime view: one bounded probe per configured provider plus
      // Ollama's loaded-model list. Admin-only; keys never leave the server.
      if (req.method === "GET" && url.pathname === "/api/admin/runtime") {
        if (!requireAdmin()) return;
        const status = await state.providerAdmin.runtimeStatus();
        sendJson(res, 200, status);
        return;
      }
      if (req.method === "POST" && url.pathname === "/api/admin/providers") {
        if (!requireAdmin()) return;
        const body = await bodyOr400();
        if (body === null) return;
        const action = String((body && body.action) || "").toLowerCase();
        if (action === "save") {
          const out = await state.providerAdmin.saveProvider(body);
          if (out.ok) {
            syncAgentMap();
            refreshServed();
          }
          sendJson(res, out.ok ? 200 : (out.status || 400), out);
          return;
        }
        if (action === "test") {
          // Phase AY: the panel Test button sends only the id. An env
          // provider's base URL lives in env, not its DB row, so fill
          // it from the one resolver (configForId) when absent.
          if (body && body.id && !body.baseUrl && !body.socketPath) {
            try {
              const cfg = configForId(String(body.id).trim().toLowerCase());
              if (cfg && cfg.baseUrl) body.baseUrl = cfg.baseUrl;
              if (cfg && cfg.socketPath) body.socketPath = cfg.socketPath;
              if (cfg && cfg.type && !body.type) body.type = cfg.type;
            } catch (_) { /* provider-admin reports the missing base */ }
          }
          const out = await state.providerAdmin.testProvider(body);
          if (out.ok && out.persisted) {
            syncAgentMap();
            refreshServed();
          }
          sendJson(res, out.ok ? 200 : (out.status || 400), out);
          return;
        }
        if (action === "sync") {
          const out = await state.providerAdmin.syncProviders(body);
          if (out.ok) {
            // Re-read ENV into the registry, the same way the boot
            // "seed" step builds it (buildEnvProviders — one shared
            // place, not two): an env edit is picked up by a sync.
            // A provider the admin disabled must stay disabled across the
            // mirror write, or every sync would silently re-enable it:
            // loadDisabledState is the same boot rule.
            const disabled = new Set(loadDisabledState(state.db).disabledProviders);
            const envList = buildEnvProviders(process.env).map((p) =>
              disabled.has(p.id) ? Object.assign({}, p, { enabled: false }) : p,
            );
            const envMirror = syncProviders({
              db: state.db,
              providers: envList,
            });
            syncAgentMap();
            refreshServed();
            sendJson(res, 200, { ...out, envMirror });
          } else {
            sendJson(res, out.status || 400, out);
          }
          return;
        }
        if (action === "enable" || action === "disable" || action === "toggle") {
          // Runtime provider switch. providers.enabled=0 is durable: the
          // boot seed reads it (loadDisabledState) and keeps the model
          // rows while serving nothing from that provider.
          const out = state.providerAdmin.setProviderEnabled({
            id: body && body.id,
            enabled: action === "toggle" ? undefined : action === "enable",
          });
          if (out.ok) {
            syncAgentMap();
            refreshServed();
          }
          sendJson(res, out.ok ? 200 : (out.status || 400), out);
          return;
        }
        if (action === "validate") {
          const out = state.providerAdmin.validateProvider(body);
          sendJson(res, out.ok ? 200 : 400, out);
          return;
        }
        // Default provider (tried first): stored in providers.is_default,
        // which outranks the DEFAULT_PROVIDER env value. Empty id clears
        // the flag and hands control back to env, then priority order.
        if (action === "set-default") {
          const out = state.providerAdmin.setDefaultProvider(body);
          sendJson(res, out.ok ? 200 : (out.status || 400), out);
          return;
        }
        sendJson(res, 400, { error: "unknown-action", action });
        return;
      }
      if (req.method === "DELETE" && url.pathname.startsWith("/api/admin/providers/")) {
        if (!requireAdmin()) return;
        const id = decodeURIComponent(url.pathname.slice("/api/admin/providers/".length));
        const out = state.providerAdmin.deleteProvider(id);
        if (out.ok) {
          // A deleted custom_N defined in env comes back from env
          // (same mirror as boot), so the delete cannot pretend an
          // env provider is gone.
          if (out.wasCustom) {
            syncProviders({ db: state.db, providers: buildEnvProviders(process.env) });
          }
          syncAgentMap();
          refreshServed();
        }
        sendJson(res, out.ok ? 200 : (out.status || 400), out);
        return;
      }
      if (req.method === "POST" && url.pathname === "/v1/chat/completions") {
        const body = await bodyOr400();
        if (body === null) return;
        // Phase Q: usage context (route + user) for the request log.
        const usageCtx = { route: "chat", userId: user ? user.id : "" };
        if (state.usage) state.usage.recordSessionTouch(usageCtx.userId, "chat");
        // Phase R: the context pack (which project's SSOT/syllabus/memory)
        // + the client heartbeat (the client list survives a restart).
        const contextCtx = await resolveContextCtx(body, user);
        if (state.contextPack) state.contextPack.updateClientHeartbeat(usageCtx.userId, user ? user.name : "");
        // Phase AS: validate once (sampling, client model, tool_choice)
        // and pass the parsed params down — the JSON and SSE paths
        // refuse the same bad input before any work (and before headers).
        const params = validateOpenaiParams(body || {});
        if (!params.ok) {
          sendOpenaiError(res, params.status || 400, params.code, params.message, "invalid_request_error", params.param);
          return;
        }
        // Phase P: stream:true gets an SSE stream (handleChatStream writes
        // it and ends the response); anything else gets the JSON reply.
        if (body && body.stream === true) {
          // Phase AY: record the user turn server-side; the chat
          // page's conversation sync fills in the full thread.
          persistChatTurn(user, body, "");
          await handleChatStream(body, res, usageCtx, contextCtx, params, false);
          return;
        }
        const out = await handleChat(body || {}, usageCtx, contextCtx, params);
        if (out.status === 200) {
          const choice = out.body.choices && out.body.choices[0];
          persistChatTurn(user, body, choice && choice.message ? choice.message.content : "");
        }
        sendJson(res, out.status, out.body);
        return;
      }
      // ─── Phase AS: the rest of the OpenAI-compatible surface ───────
      if (req.method === "POST" && url.pathname === "/v1/completions") {
        const body = await bodyOr400();
        if (body === null) return;
        // A legacy prompt completion is the same one-gate chat with a
        // synthesized user message; the answer is reshaped to the
        // legacy text_completion shape. Tools run server-side and are
        // NOT surfaced in the legacy shape (no tool_calls field there).
        const prompt = typeof body.prompt === "string" ? body.prompt
          : Array.isArray(body.prompt) ? body.prompt.filter((p) => typeof p === "string").join("\n")
          : "";
        if (!prompt.trim()) {
          sendOpenaiError(res, 400, "invalid_request_error", "prompt is required", "invalid_request_error", "prompt");
          return;
        }
        const chatBody = { ...body, messages: [{ role: "user", content: prompt }] };
        const usageCtx = { route: "completions", userId: user ? user.id : "" };
        if (state.usage) state.usage.recordSessionTouch(usageCtx.userId, "completions");
        const contextCtx = await resolveContextCtx(chatBody, user);
        if (state.contextPack) state.contextPack.updateClientHeartbeat(usageCtx.userId, user ? user.name : "");
        const params = validateOpenaiParams(chatBody);
        if (!params.ok) {
          sendOpenaiError(res, params.status || 400, params.code, params.message, "invalid_request_error", params.param);
          return;
        }
        if (body.stream === true) {
          await handleChatStream(chatBody, res, usageCtx, contextCtx, params, true);
          return;
        }
        const out = await handleChat(chatBody, usageCtx, contextCtx, params);
        if (out.status !== 200) {
          sendJson(res, out.status, out.body);
          return;
        }
        const choice = out.body.choices && out.body.choices[0];
        sendJson(res, 200, {
          id: out.body.id,
          object: "text_completion",
          created: out.body.created,
          model: out.body.model,
          choices: [{ index: 0, text: choice && choice.message ? choice.message.content : "", finish_reason: "stop" }],
          usage: out.body.usage,
        });
        return;
      }
      if (req.method === "POST" && url.pathname === "/v1/embeddings") {
        const body = await bodyOr400();
        if (body === null) return;
        const input = body.input;
        if (typeof input !== "string" && !Array.isArray(input)) {
          sendOpenaiError(res, 400, "invalid_request_error", "input is required (a string or an array of strings)", "invalid_request_error", "input");
          return;
        }
        if (Array.isArray(input) && (input.length === 0 || input.some((s) => typeof s !== "string" || !s))) {
          sendOpenaiError(res, 400, "invalid_request_error", "input must be a non-empty string or an array of non-empty strings", "invalid_request_error", "input");
          return;
        }
        if (typeof input === "string" && !input.trim()) {
          sendOpenaiError(res, 400, "invalid_request_error", "input must not be empty", "invalid_request_error", "input");
          return;
        }
        const model = resolveClientModel(body);
        if (!model.ok) {
          sendOpenaiError(res, model.status, model.code, model.message, "invalid_request_error", model.param);
          return;
        }
        // The client model is the model to embed with; without one the
        // routed agent's model is used (same rule as chat).
        const real = model.real || (() => {
          const route = routeSingle(typeof input === "string" ? input : input[0], state.pool, {});
          if (!route.ok) return null;
          const r = resolveAgentModel(route.agentId);
          return r.ok ? r.model : null;
        })();
        if (!real) {
          sendOpenaiError(res, 404, "model_not_found", "no model could be resolved for this request", "invalid_request_error", "model");
          return;
        }
        const row = resolveModelRow(real);
        if (!row) {
          sendOpenaiError(res, 404, "model_not_found", "model not served", "invalid_request_error", "model");
          return;
        }
        let dims = undefined;
        if (body.dimensions !== undefined && body.dimensions !== null) {
          dims = Number(body.dimensions);
          if (!Number.isInteger(dims) || dims < 1) {
            sendOpenaiError(res, 400, "invalid_request_error", "dimensions must be a positive integer", "invalid_request_error", "dimensions");
            return;
          }
        }
        const r = await embeddings({ providerId: row.provider, model: real, apiModel: row.api_model, input, dimensions: dims });
        if (!r.ok) {
          if (r.error === "embeddings-unsupported") {
            sendOpenaiError(res, 501, "not_implemented", "this provider does not support embeddings", "server_error", "model");
            return;
          }
          sendOpenaiError(res, r.statusCode && r.statusCode >= 400 ? r.statusCode : 502, "server_error", r.error || "provider-failed", "server_error", null);
          return;
        }
        const data = r.normalized && Array.isArray(r.normalized.data) ? r.normalized.data : [];
        const usage = r.usage || {
          prompt_tokens: estimateTokens(typeof input === "string" ? input : input.join("\n")),
          total_tokens: estimateTokens(typeof input === "string" ? input : input.join("\n")),
        };
        sendJson(res, 200, {
          object: "list",
          data: data.map((d, i) => ({ object: "embedding", index: typeof d.index === "number" ? d.index : i, embedding: d.embedding })),
          model: model.alias || modelAlias(real),
          usage,
        });
        return;
      }
      if (req.method === "POST" && url.pathname === "/v1/audio/transcriptions") {
        // Phase AT lookup, Phase AY fallback: only models mapped to
        // the "audio" service serve transcription. No mapped model ->
        // honest chat-completion fallback (handleServiceFallback),
        // never fake audio. A mapped model still fails closed here:
        // no adapter implements transcription yet.
        let raw;
        try {
          raw = await readRawBodyBuffer(req);
        } catch (e) {
          sendJson(res, 400, { error: e && e.message === "body-too-large" ? "body-too-large" : "read-failed" });
          return;
        }
        const looked = resolveServiceRoute("audio", serviceModelAlias(raw, req.headers["content-type"] || ""));
        if (!looked.ok && looked.noMapping) {
          const out = await handleServiceFallback("audio", looked.alias, serviceRequestText(raw, req.headers["content-type"] || ""), user);
          sendJson(res, out.status, out.body);
          return;
        }
        if (!looked.ok) {
          sendOpenaiError(res, looked.status, looked.code, looked.message, looked.type, looked.param);
          return;
        }
        sendOpenaiError(res, 501, "not_implemented", "audio transcription is not implemented for this provider", "server_error", "model");
        return;
      }
      if (req.method === "POST" && url.pathname === "/v1/audio/speech") {
        let raw;
        try {
          raw = await readRawBodyBuffer(req);
        } catch (e) {
          sendJson(res, 400, { error: e && e.message === "body-too-large" ? "body-too-large" : "read-failed" });
          return;
        }
        const looked = resolveServiceRoute("audio", serviceModelAlias(raw, req.headers["content-type"] || ""));
        if (!looked.ok && looked.noMapping) {
          const out = await handleServiceFallback("audio", looked.alias, serviceRequestText(raw, req.headers["content-type"] || ""), user);
          sendJson(res, out.status, out.body);
          return;
        }
        if (!looked.ok) {
          sendOpenaiError(res, looked.status, looked.code, looked.message, looked.type, looked.param);
          return;
        }
        sendOpenaiError(res, 501, "not_implemented", "audio speech is not implemented for this provider", "server_error", "model");
        return;
      }
      if (req.method === "POST" && url.pathname === "/v1/video/generations") {
        // Phase AT lookup, Phase AY fallback: no video model mapped
        // -> honest chat-completion fallback, never fake video. A
        // future video model is mapped through the admin route.
        let raw;
        try {
          raw = await readRawBodyBuffer(req);
        } catch (e) {
          sendJson(res, 400, { error: e && e.message === "body-too-large" ? "body-too-large" : "read-failed" });
          return;
        }
        const looked = resolveServiceRoute("video", serviceModelAlias(raw, req.headers["content-type"] || ""));
        if (!looked.ok && looked.noMapping) {
          const out = await handleServiceFallback("video", looked.alias, serviceRequestText(raw, req.headers["content-type"] || ""), user);
          sendJson(res, out.status, out.body);
          return;
        }
        if (!looked.ok) {
          sendOpenaiError(res, looked.status, looked.code, looked.message, looked.type, looked.param);
          return;
        }
        sendOpenaiError(res, 501, "not_implemented", "video generation is not implemented for this provider", "server_error", "model");
        return;
      }
      if (url.pathname === "/mcp") {
        // Phase AS: MCP over HTTP (Streamable HTTP, JSON form). POST
        // is the gateway-native endpoint (modules/mcp-protocol.js +
        // executeWsMcpTool); GET is 405 — the SSE stream form is not
        // offered, POST + WebSocket /ws cover MCP. This makes the URL
        // /api/config/mcp advertises live instead of a 404.
        if (req.method === "GET") {
          sendJson(res, 405, { error: "method-not-allowed", reason: "GET /mcp is not offered; use POST /mcp (JSON-RPC) or the WebSocket MCP endpoint" });
          return;
        }
        if (req.method === "POST") {
          let raw;
          try {
            raw = await readRawBodyBuffer(req);
          } catch (e) {
            sendJson(res, 400, mcpJsonRpcError(null, -32700, e && e.message === "body-too-large" ? "request body too large" : "Parse error"));
            return;
          }
          await handleMcpHttp(req, res, raw.toString("utf8"));
          return;
        }
      }
      if (req.method === "POST" && url.pathname === "/api/chat/upload") {
        // Phase AS (gap #118): one file per call, multipart/form-data
        // only. Bounded by MAX_BODY_SIZE on the raw read and by
        // ATTACHMENT_MAX_BYTES per file (saveUpload). Stored under
        // <APP_ROOT>/.zombie/uploads, never executed, never escaping
        // the root (saveUpload owns the path). The response carries the
        // upload id (sha256) for body.attachments — never an absolute
        // server path.
        const contentType = req.headers["content-type"] || "";
        const boundary = parseBoundary(contentType);
        if (!boundary) {
          sendJson(res, 415, { error: "multipart-required", reason: "content-type must be multipart/form-data" });
          return;
        }
        let raw;
        try {
          raw = await readRawBodyBuffer(req);
        } catch (e) {
          sendJson(res, 400, { error: e && e.message === "body-too-large" ? "body-too-large" : "read-failed" });
          return;
        }
        let parsed;
        try {
          parsed = parseMultipart(raw, boundary);
        } catch (e) {
          sendJson(res, e && e.status ? e.status : 400, { error: e && e.code ? e.code : "multipart-error", reason: e && e.message ? e.message : "multipart parse failed" });
          return;
        }
        const file = parsed.files.find((f) => f.field === "file");
        if (!file) {
          sendJson(res, 400, { error: "file-required", reason: "multipart body must contain one file part named \"file\"" });
          return;
        }
        let saved;
        try {
          saved = saveUpload({ root: APP_ROOT, name: file.filename, mime: file.mime, data: file.data });
        } catch (e) {
          sendJson(res, e && e.status ? e.status : 400, { error: e && e.code ? e.code : "attachment-error", reason: e && e.message ? e.message : "upload failed" });
          return;
        }
        sendJson(res, 200, {
          ok: true,
          id: saved.id,
          sha256: saved.sha256,
          name: saved.name,
          mime: saved.mime,
          kind: saved.kind,
          bytes: saved.bytes,
          ext: saved.ext,
          deduped: saved.deduped,
        });
        return;
      }
      if (req.method === "POST" && url.pathname === "/api/connect") {
        // Phase V (#132): the route authenticates itself — the global
        // gate above is skipped for it, because a keyless session is
        // proven from body.session_id, and the body is only read here.
        // handleConnect runs the full precedence (key -> keyless session
        // -> 401) and never creates a session without auth.
        const body = await bodyOr400();
        if (body === null) return;
        const out = await handleConnect(body, req);
        sendJson(res, out.status, out.body);
        return;
      }
      if (
        req.method === "POST" &&
        (url.pathname === "/v1/mission" || url.pathname === "/api/mission")
      ) {
        const body = await bodyOr400();
        if (body === null) return;
        const usageCtx = { route: "mission", userId: user ? user.id : "" };
        if (state.usage) state.usage.recordSessionTouch(usageCtx.userId, "mission");
        const contextCtx = await resolveContextCtx(body, user);
        if (state.contextPack) state.contextPack.updateClientHeartbeat(usageCtx.userId, user ? user.name : "");
        const out = await handleMission(body || {}, usageCtx, contextCtx);
        sendJson(res, out.status, out.body);
        return;
      }
      // ── Phase O: API integration (read-only GET routes + POST /api/normalize).
      // Every route below calls a module that already exists (present-not-
      // wired, FEATURE-GAP-CHECK.md). All are behind Phase M auth; the
      // admin ones additionally need role "admin".
      if (req.method === "GET" && url.pathname === "/api/system") {
        if (!requireAdmin()) return;
        sendJson(res, 200, { ok: true, system: compactSystemInfo() });
        return;
      }
      if (req.method === "GET" && url.pathname === "/identity") {
        if (!state.identity) {
          sendJson(res, 503, { error: "identity-unavailable", reason: "identity.json is missing or invalid" });
          return;
        }
        // The owner's personal email is not for every authed user (M6):
        // only admins see the full identity. Others get it without
        // contact.email (the public website + the rest are fine).
        const identity = state.identity;
        if (user && user.role === "admin") {
          sendJson(res, 200, { ok: true, identity });
          return;
        }
        const { contact, ...rest } = identity;
        const publicContact = contact && typeof contact === "object"
          ? { ...contact, email: undefined }
          : contact;
        sendJson(res, 200, { ok: true, identity: { ...rest, contact: publicContact } });
        return;
      }
      if (req.method === "GET" && url.pathname === "/api/domain") {
        if (!requireAdmin()) return;
        sendJson(res, 200, { ok: true, domain: getDomainConfig(detectDomain(req.headers.host)) });
        return;
      }
      if (req.method === "GET" && url.pathname === "/api/agents") {
        const loaded = loadAgentsSafe();
        if (loaded.error) {
          console.error("[API] /api/agents load failed: " + loaded.error);
          sendJson(res, 500, { error: "agents-unavailable" });
          return;
        }
        sendJson(res, 200, { ok: true, agents: loaded.agents.map(stripAgent) });
        return;
      }
      if (req.method === "GET" && url.pathname === "/api/admin/agents-status") {
        if (!requireAdmin()) return;
        const loaded = loadAgentsSafe();
        if (loaded.error) {
          console.error("[API] /api/admin/agents-status load failed: " + loaded.error);
          sendJson(res, 500, { error: "agents-unavailable" });
          return;
        }
        sendJson(res, 200, { ok: true, agents: loaded.agents, note: "usage stats arrive with gap #22 (usage tracking)" });
        return;
      }
      if (req.method === "GET" && url.pathname === "/api/tools/manifest") {
        // Pass the live tools (BUILTIN_TOOLS carry inputSchema; external
        // tools carry fullName + inputSchema) so the manifest is computed
        // from schemas, not from a hardcoded count.
        const allTools = BUILTIN_TOOLS.concat(state.mcpRegistry ? state.mcpRegistry.getAllTools() : []);
        sendJson(res, 200, { ok: true, manifest: toolsManifest(allTools) });
        return;
      }
      if (req.method === "GET" && url.pathname === "/api/sessions") {
        // Sessions are stripped (gap: H4 — no IP, no metadata), and the
        // store stats drop archive_dir (gap: M4 — an absolute server path).
        const store = state.sessionStore.stats();
        const scopedSessions = state.sessions.readSessions()
          .filter((sess) => (user && user.role === "admin") || sess.client_id === user.id);
        sendJson(res, 200, {
          ok: true,
          sessions: scopedSessions.map(stripSession),
          store: {
            resident: store.resident, max_resident: store.max_resident,
            evictions: store.evictions, appends: store.appends,
          },
        });
        return;
      }
      if (req.method === "GET" && url.pathname === "/api/sessions/search") {
        // Phase AK (#104): session search. The old route
        // (zombiebd-copy/api.js:16792) answered GET
        // /api/sessions/search?q=keyword with no auth at all and
        // searched the project-memory store archives (store.search)
        // or a sessions _index.json fallback — keyword match over
        // archived session text. The thin equivalent searches the
        // live session registry (readSessions) — the one store, no
        // copy, no archive index — and only over the stripped
        // public shape, so the match never sees IP or metadata.
        // Auth is fail-closed: the handler gate above already 401s
        // without a key. Scoping is per-user: a non-admin caller
        // sees only sessions whose client_id is their own user id
        // (the same client_id match Phase V /api/connect uses);
        // an admin sees all. The old anonymous access is NOT
        // restored. The model field is the alias (modelAlias);
        // a session whose model has no alias drops the field
        // (stripAgent's fail-closed rule), so a search can never
        // surface a real model name — and q matches the alias,
        // never the real name. ?q= is the old param (missing or
        // empty matches everything in scope, as the old empty
        // keyword did); over MAX_QUERY_LENGTH chars is 400
        // (invalid-query). ?limit= bounds the returned rows
        // (default = the env SSOT SESSION_SEARCH_LIMIT, which is
        // also the max); a non-integer, zero, negative or
        // over-max limit is 400 (invalid-limit), never clamped
        // silently. No agent filter: the old route had none, and
        // agent_id lives in server-side metadata, which never
        // leaves the server.
        const q = url.searchParams.get("q") || "";
        if (q.length > MAX_QUERY_LENGTH) {
          sendJson(res, 400, { error: "invalid-query" });
          return;
        }
        const maxLimit = sizeLimit("SESSION_SEARCH_LIMIT");
        let limit = maxLimit;
        const limitRaw = url.searchParams.get("limit");
        if (limitRaw !== null) {
          if (!/^\d+$/.test(limitRaw)) {
            sendJson(res, 400, { error: "invalid-limit" });
            return;
          }
          limit = Number(limitRaw);
          if (!Number.isSafeInteger(limit) || limit < 1 || limit > maxLimit) {
            sendJson(res, 400, { error: "invalid-limit" });
            return;
          }
        }
        const isAdmin = user && user.role === "admin";
        const scoped = state.sessions.readSessions().filter((s) => isAdmin || s.client_id === user.id);
        const stripped = scoped.map((s) => {
          const out = stripSession(s);
          if (out.model) {
            const alias = modelAlias(out.model);
            if (alias) out.model = alias;
            else delete out.model;
          }
          return out;
        });
        const matched = searchSessions(stripped, q);
        sendJson(res, 200, {
          ok: true,
          query: q,
          results: matched.slice(0, limit),
          count: Math.min(matched.length, limit),
          total: matched.length,
          limit,
        });
        return;
      }
      const sessionIdMatch = req.method === "GET" && url.pathname.match(/^\/api\/sessions\/([^/]+)$/);
      if (sessionIdMatch) {
        const found = state.sessions.readSessions().find((s) => s.id === sessionIdMatch[1]);
        if (!found) {
          sendJson(res, 404, { error: "session-not-found", id: sessionIdMatch[1] });
          return;
        }
        // Phase AO: a non-admin sees only their own sessions — the
        // same client_id match /api/sessions/search uses. Another
        // user's session looks exactly like a missing one (404),
        // never a different error that would reveal it exists.
        const isAdmin = user && user.role === "admin";
        if (!isAdmin && (!user || found.client_id !== user.id)) {
          sendJson(res, 404, { error: "session-not-found", id: sessionIdMatch[1] });
          return;
        }
        sendJson(res, 200, { ok: true, session: stripSession(found) });
        return;
      }
      if (req.method === "GET" && url.pathname === "/api/syllabus") {
        const dir = await resolveProjectDir(url.searchParams.get("project"));
        if (!dir) {
          sendJson(res, 404, { error: "project-not-found", hint: "pass ?project=<slug> of an existing project" });
          return;
        }
        sendJson(res, 200, { ok: true, project: url.searchParams.get("project"), syllabus: readSyllabus(dir) });
        return;
      }
      if (req.method === "GET" && url.pathname === "/api/ssot") {
        const dir = await resolveProjectDir(url.searchParams.get("project"));
        if (!dir) {
          sendJson(res, 404, { error: "project-not-found", hint: "pass ?project=<slug> of an existing project" });
          return;
        }
        const wsPaths = ensureWorkspacePaths(dir);
        // The fingerprint's dir is the absolute project path on the server
        // (gap: M3). The client gets the slug instead — the path stays inside.
        const fingerprint = workspaceFingerprint(dir);
        fingerprint.dir = url.searchParams.get("project");
        sendJson(res, 200, {
          ok: true,
          project: url.searchParams.get("project"),
          fingerprint,
          ssot: readTextCached(wsPaths.ssot),
        });
        return;
      }
      if (req.method === "GET" && url.pathname === "/api/memory") {
        const dir = await resolveProjectDir(url.searchParams.get("project"));
        if (!dir) {
          sendJson(res, 404, { error: "project-not-found", hint: "pass ?project=<slug> of an existing project" });
          return;
        }
        // readState only: recent/search would trigger a legacy-file
        // migration (and delete the legacy files) on a GET.
        sendJson(res, 200, { ok: true, project: url.searchParams.get("project"), state: state.projectMemory.readState(dir) });
        return;
      }
      if (req.method === "GET" && url.pathname === "/api/mcp-clients") {
        // Phase AO: listServers() carries raw server URLs (which
        // may hold credentials) and internal error text. The old
        // route answered any authed user, and the integration test
        // still calls it with a user key — so non-admins get the
        // stripped shape (name/transport/status/tools/lastSeen
        // only); admins keep the full shape, as on
        // /api/admin/mcp-connections.
        const isAdmin = user && user.role === "admin";
        const servers = state.mcp.listServers().map((s) => (isAdmin ? s : {
          name: s.name, transport: s.transport, status: s.status,
          tools: s.tools, lastSeen: s.lastSeen,
        }));
        sendJson(res, 200, {
          ok: true,
          servers,
          tools: state.mcpRegistry ? state.mcpRegistry.getAllTools() : [],
        });
        return;
      }
      if (req.method === "GET" && url.pathname === "/api/clients") {
        // Phase R: the client list is the persisted clients (clients.json,
        // updated by every authenticated request's heartbeat) merged with
        // the live sessions — so a client survives a restart.
        const byClient = new Map();
        if (state.contextPack) {
          for (const c of state.contextPack.readClients()) {
            byClient.set(c.id, { client_id: c.id, editor: c.name || "unknown", last_seen: c.last_seen_at ? new Date(c.last_seen_at).toISOString() : "", sessions: Number.isInteger(c.sessions) ? c.sessions : 0 });
          }
        }
        for (const s of state.sessions.readSessions()) {
          const key = s.client_id || "anonymous";
          const prev = byClient.get(key);
          if (!prev) {
            byClient.set(key, { client_id: key, editor: s.editor || "unknown", last_seen: s.created_at || "", sessions: 1 });
          } else {
            prev.sessions += 1;
            if (String(s.created_at || "") > String(prev.last_seen || "")) {
              prev.last_seen = s.created_at;
              prev.editor = s.editor || prev.editor;
            }
          }
        }
        sendJson(res, 200, { ok: true, clients: Array.from(byClient.values()) });
        return;
      }
      if (req.method === "GET" && url.pathname === "/api/events") {
        // Phase AF (#72): in-house SSE push — subscribe to the mission
        // channel. The handler gate above already 401s without auth, so
        // only an authenticated user ever reaches this route; the pusher
        // itself also requires the user (no anonymous subscriber). The
        // stream stays open until the client disconnects, and the
        // pusher unsubscribes it then — no leaked subscriber. Only the
        // one channel exists; anything else is 400, never a silent
        // subscription to nothing.
        if (!state.pusher) {
          sendJson(res, 503, { error: "pusher-unavailable" });
          return;
        }
        const channel = url.searchParams.get("channel") || "mission-barisal";
        const sub = state.pusher.subscribe(res, { user, channel });
        if (!sub.ok) {
          sendJson(res, sub.reason === "unknown-channel" ? 400 : 503, { error: sub.reason });
          return;
        }
        return;
      }
      if (req.method === "GET" && url.pathname === "/api/transports") {
        // Phase AG (#79): the live transport inventory. Admin-only:
        // the old code served this route to the admin panel alone,
        // always with the admin token, and listener state (ports,
        // UDS state, connection counts) is server internals — the
        // same reason /api/domain is admin-only. The handler gate
        // above already 401s without auth; requireAdmin adds 403
        // for a non-admin user. Fail-closed: without a booted
        // adapter there is no inventory to report (503, never an
        // invented one). The body is the adapter's describePublic()
        // projection plus the pusher's describe() — no absolute
        // paths (the old route leaked working_dir, bound_path and
        // curl commands with PROJECT_ROOT; M4 forbids that here),
        // no provider or model names (routing targets, not
        // transports — the old route's providers block is
        // deliberately not carried over), no secrets. gRPC/stdio/
        // HTTPS from the old route are not listed: this gateway
        // binds no such listener, and the inventory reports only
        // what the adapter actually owns.
        if (!requireAdmin()) return;
        if (!state.transport) {
          sendJson(res, 503, { error: "transport-unavailable" });
          return;
        }
        sendJson(res, 200, {
          ok: true,
          generated_at: new Date().toISOString(),
          transports: state.transport.describePublic(),
          pusher: state.pusher ? state.pusher.describe() : null,
        });
        return;
      }
      if (req.method === "GET" && url.pathname === "/api/pusher-config") {
        // Phase AH (#88): the in-house pusher's public config.
        // Admin-only: the old route answered the admin panel alone,
        // always with the admin token, and listener state (caps,
        // live subscriber count) is server internals — the same
        // reason /api/transports is admin-only. The handler gate
        // above already 401s without auth; requireAdmin adds 403
        // for a non-admin user. Fail-closed: without a booted
        // pusher there is no config to report (503, never an
        // invented one). The old body was Pusher.com's key +
        // cluster (zombiebd-copy/api.js:13501) — that integration
        // is gone (Phase AF removed the dead PUSHER_* keys), so no
        // key or cluster is returned here: the client connects to
        // the SSE endpoint below, on this same server, with its
        // own auth. Everything in the body comes from the live
        // pusher's describe() plus the fixed endpoint path and
        // the pusher's own event names — no secret, no absolute
        // path, no provider or model name.
        if (!requireAdmin()) return;
        if (!state.pusher) {
          sendJson(res, 503, { error: "pusher-unavailable" });
          return;
        }
        const d = state.pusher.describe();
        sendJson(res, 200, {
          ok: true,
          generated_at: new Date().toISOString(),
          enabled: true,
          transport: "sse",
          endpoint: "/api/events",
          channel: d.channel,
          events: Object.values(state.pusher.EVENTS),
          maxSubscribers: d.maxSubscribers,
          maxQueue: d.maxQueue,
          keepAliveMs: d.keepAliveMs,
          subscribers: d.subscribers,
          delivered: d.delivered,
          dropped: d.dropped,
          eventsSent: d.events,
        });
        return;
      }
      if (req.method === "GET" && url.pathname === "/api/admin/session-log") {
        // Phase AI (#94): the session-log reader. The old route
        // answered the admin panel alone (zombiebd-copy/api.js:13716,
        // admin gate), returning session_log rows (LIMIT 100) + recent
        // request_log rows (LIMIT 50) + the live session count + the
        // lifetime agent-call total — so the thin equivalent is
        // requireAdmin(). The handler gate above already 401s without
        // auth; requireAdmin adds 403 for a non-admin user.
        // Fail-closed: without a booted usage tracker there is no log
        // to read (503, never an invented one). The rows come from the
        // existing session_log / request_log tables through the usage
        // tracker — the route keeps no copy. The old table held
        // editor/agent/model/provider/user_agent per session; ours
        // holds only at/user_id/route (Phase Q), so there is no user
        // agent or IP to leak. request_log rows DO hold the real model
        // name, so each row's model is replaced by its alias
        // (modelAlias) and omitted when no alias exists — the same
        // fail-closed rule as stripAgent. Provider stays: it is a
        // routing id, and the admin stats/providers routes already
        // list it. ?limit= bounds the session rows (default = the env
        // SSOT SESSION_LOG_LIMIT, which is also the max); a
        // non-integer, zero, negative or over-max limit is 400, never
        // clamped silently. Recent rows are always
        // SESSION_LOG_RECENT_LIMIT.
        if (!requireAdmin()) return;
        if (!state.usage) {
          sendJson(res, 503, { error: "usage-unavailable" });
          return;
        }
        const maxLimit = sizeLimit("SESSION_LOG_LIMIT");
        let limit = maxLimit;
        const limitRaw = url.searchParams.get("limit");
        if (limitRaw !== null) {
          if (!/^\d+$/.test(limitRaw)) {
            sendJson(res, 400, { error: "invalid-limit" });
            return;
          }
          limit = Number(limitRaw);
          if (!Number.isSafeInteger(limit) || limit < 1 || limit > maxLimit) {
            sendJson(res, 400, { error: "invalid-limit" });
            return;
          }
        }
        const sessions = state.usage.listSessionLog(limit);
        const recent = state.usage.listRecentRequests(sizeLimit("SESSION_LOG_RECENT_LIMIT")).map((r) => {
          const out = {
            id: r.id, at: r.at, route: r.route, agent: r.agent,
            provider: r.provider, status: r.status, ms: r.ms, user_id: r.user_id,
          };
          const alias = modelAlias(r.model);
          if (alias) out.model = alias;
          return out;
        });
        let active = null;
        try {
          active = state.sessions ? state.sessions.readSessions().length : null;
        } catch (_) {
          active = null;
        }
        sendJson(res, 200, {
          ok: true,
          generated_at: new Date().toISOString(),
          limit,
          sessions,
          recent,
          active,
          agent_calls: state.usage.countAgentCalls(),
        });
        return;
      }
      if (req.method === "GET" && (url.pathname === "/api/locks" || url.pathname.startsWith("/api/locks/"))) {
        // Phase AJ (#96): the lock-log reader. The old route
        // (zombiebd-copy/api.js:13824) answered with three shapes —
        // /api/locks (latest 50 + stats), /api/locks/stats,
        // /api/locks/YYYY-MM-DD — and read the daily JSON files
        // directly, with no auth at all. The thin equivalent keeps
        // the three shapes but is admin-only: the handler gate above
        // already 401s without auth, requireAdmin adds 403 for a
        // non-admin user, because lock entries carry session ids and
        // input previews. The old anonymous access is NOT restored
        // — fail-closed. Fail-closed: without a booted lock log there
        // is nothing to read (503, never invented). Entries come from
        // the existing lock-log module (readLockLogs/getLockStats) —
        // the route keeps no copy. The module filters secret keys
        // from details at write time; the route re-applies the same
        // filter at read time (sanitizeEntry) so a day file written
        // before the filter still cannot leak. A real model name in
        // an entry is replaced by its alias (modelAlias) and omitted
        // when no alias exists — the same fail-closed rule as
        // stripAgent; the same masking runs over every free-text
        // field that could name a model (error, input_preview, and
        // string detail values) and over the error strings inside
        // stats, through stripRealNames. Provider stays: it is a
        // routing id, and the admin stats/providers routes already
        // list it. ?limit= bounds the base route's latest entries
        // (default = the env SSOT LOCK_LOG_LIMIT, which is also the
        // max); a non-integer, zero, negative or over-max limit is
        // 400, never clamped silently. The date is validated
        // strictly (YYYY-MM-DD and a real calendar date); anything
        // else is 400, never a path escape — readLockLogs itself
        // only joins a validated date.
        if (!requireAdmin()) return;
        if (!state.lockLog) {
          sendJson(res, 503, { error: "lock-log-unavailable" });
          return;
        }
        const isRealDate = (s) => {
          if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
          const d = new Date(s + "T00:00:00.000Z");
          return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s;
        };
        const map = realToAliasMap();
        const maskText = (v) => (typeof v === "string" ? stripRealNames(v, map) : v);
        const maskEntry = (e) => {
          const out = state.lockLog.sanitizeEntry(e);
          const alias = modelAlias(out.model);
          if (alias) out.model = alias;
          else delete out.model;
          // Free-text fields can name a real model too — mask them.
          if (typeof out.error === "string") out.error = maskText(out.error);
          if (typeof out.input_preview === "string") out.input_preview = maskText(out.input_preview);
          if (out.details && typeof out.details === "object") {
            const d = {};
            for (const [k, v] of Object.entries(out.details)) d[k] = maskText(v);
            out.details = d;
          }
          return out;
        };
        const maskStats = (s) => {
          const stats = { ...s, latest: (s.latest || []).map(maskEntry) };
          for (const a of Object.values(stats.by_agent || {})) {
            if (Array.isArray(a.errors)) a.errors = a.errors.map((x) => stripRealNames(String(x), map));
          }
          for (const h of Object.values(stats.agent_health || {})) {
            if (Array.isArray(h.recent_errors)) h.recent_errors = h.recent_errors.map((x) => stripRealNames(String(x), map));
          }
          return stats;
        };
        const generated_at = new Date().toISOString();
        const tail = url.pathname === "/api/locks" ? "" : url.pathname.slice("/api/locks/".length);
        if (tail === "stats") {
          sendJson(res, 200, { ok: true, generated_at, stats: maskStats(state.lockLog.getLockStats()) });
          return;
        }
        if (tail) {
          if (!isRealDate(tail)) {
            sendJson(res, 400, { error: "invalid-date" });
            return;
          }
          const locks = state.lockLog.readLockLogs(tail).map(maskEntry);
          sendJson(res, 200, { ok: true, generated_at, date: tail, locks, count: locks.length });
          return;
        }
        const maxLimit = sizeLimit("LOCK_LOG_LIMIT");
        let limit = maxLimit;
        const limitRaw = url.searchParams.get("limit");
        if (limitRaw !== null) {
          if (!/^\d+$/.test(limitRaw)) {
            sendJson(res, 400, { error: "invalid-limit" });
            return;
          }
          limit = Number(limitRaw);
          if (!Number.isSafeInteger(limit) || limit < 1 || limit > maxLimit) {
            sendJson(res, 400, { error: "invalid-limit" });
            return;
          }
        }
        const all = state.lockLog.readLockLogs();
        sendJson(res, 200, {
          ok: true,
          generated_at,
          limit,
          total: all.length,
          latest: all.slice(-limit).reverse().map(maskEntry),
          stats: maskStats(state.lockLog.getLockStats()),
          details: "Use /api/locks/YYYY-MM-DD for specific date, /api/locks/stats for summary",
        });
        return;
      }
      if (req.method === "GET" && url.pathname === "/api/normalize-list") {
        // Aliases, not the served real names (same rule as /v1/models, H1).
        sendJson(res, 200, { ok: true, dialects: DIALECTS, models: servedAliases() });
        return;
      }
      if (req.method === "GET" && url.pathname === "/api/mcp-remote") {
        sendJson(res, 200, { ok: true, servers: state.mcpRegistry ? state.mcpRegistry.getStatus() : [] });
        return;
      }
      if (req.method === "GET" && url.pathname === "/api/mcp-external") {
        // One DB-backed registry serves both routes: they read the same list.
        sendJson(res, 200, { ok: true, servers: state.mcpRegistry ? state.mcpRegistry.getStatus() : [] });
        return;
      }
      if (req.method === "GET" && url.pathname === "/api/modules") {
        sendJson(res, 200, { ok: true, ...moduleCatalog.buildCatalog(APP_ROOT) });
        return;
      }
      if (req.method === "POST" && url.pathname === "/api/modules/ask") {
        let body;
        try {
          body = await readBody(req);
        } catch (e) {
          sendJson(res, 400, { error: e.message });
          return;
        }
        const question = body && typeof body.question === "string" ? body.question.trim() : "";
        if (question.length < 1 || question.length > 500) {
          sendJson(res, 400, { error: "invalid-question" });
          return;
        }
        const catalog = moduleCatalog.buildCatalog(APP_ROOT);
        sendJson(res, 200, { ok: true, ...moduleCatalog.answerQuestion(catalog, question) });
        return;
      }
      if (req.method === "GET" && url.pathname === "/api/mcp-registry") {
        const registry = state.mcpRegistry;
        const servers = registry ? registry.getStatus() : [];
        const tools = registry
          ? registry.getAllTools().map((tool) => ({
              serverName: tool.serverName,
              name: tool.name,
              fullName: tool.fullName,
            }))
          : [];
        sendJson(res, 200, {
          ok: true,
          transports: registry && Array.isArray(registry.transports) ? registry.transports : [],
          servers,
          tools,
        });
        return;
      }
      if (req.method === "GET" && url.pathname === "/api/admin/mcp-connections") {
        if (!requireAdmin()) return;
        sendJson(res, 200, {
          ok: true,
          external: state.mcpRegistry ? state.mcpRegistry.getStatus() : [],
          clients: state.mcp.listServers().map(stripMcpServer),
        });
        return;
      }
      if (req.method === "GET" && url.pathname === "/status") {
        sendJson(res, 200, {
          ok: true, server: "ZombieCoder", version: VERSION,
          port: state.port, startedAt: state.startedAt,
          uptimeSec: Math.floor(process.uptime()),
        });
        return;
      }
      if (req.method === "GET" && url.pathname === "/api/config") {
        if (!requireAdmin()) return;
        const key = url.searchParams.get("key");
        if (key) {
          // Phase T: a runtime key is read from the merged runtime
          // config (stored under settings.runtime_config), not from a
          // top-level settings row.
          if (MUTABLE_RUNTIME_KEYS[key]) {
            const runtime = getRuntimeConfig(state.db);
            sendJson(res, 200, { ok: true, key, value: redactSecret(key, runtime[key]), source: "runtime" });
            return;
          }
          try {
            const resolved = resolveSetting(key, { db: state.db });
            sendJson(res, 200, { ok: true, key: resolved.key, value: redactSecret(resolved.key, resolved.value), source: resolved.source });
          } catch (e) {
            if (e instanceof ConfigError) {
              sendJson(res, e.code === "ZC_CONFIG_MISSING" ? 404 : 400, { error: e.message, code: e.code });
            } else {
              throw e;
            }
          }
          return;
        }
        const rows = state.db.prepare("SELECT key FROM settings ORDER BY key ASC").all();
        // Phase T: the merged runtime config rides along (redacted).
        const runtime = getRuntimeConfig(state.db);
        const redactedRuntime = {};
        for (const [k, v] of Object.entries(runtime)) redactedRuntime[k] = redactSecret(k, v);
        sendJson(res, 200, {
          ok: true,
          keys: rows.map((r) => r.key),
          runtime: redactedRuntime,
          filesystem: {
            mode: fsScope.mode(),
            applied: false,
            enforced_by: "project-dir-containment",
            note: "AGENT_FS_SCOPE / ALLOWED_DIRS are declared in .env but no route reads them; every file tool and /api/connect are confined to the project directory by modules/web/working-dir.js",
          },
          note: "values: GET /api/config?key=<key> (secrets are redacted)",
        });
        return;
      }
      // Phase T: POST /api/config (admin-only, gap #8) — mutate one
      // runtime config key. Only the allowlist in modules/config.js can
      // change; secrets, keys, ports and provider credentials are
      // rejected with a fixed code, never stored.
      if (req.method === "POST" && url.pathname === "/api/config") {
        if (!requireAdmin()) return;
        const body = await bodyOr400();
        if (body === null) return;
        const key = typeof body.key === "string" ? body.key.trim() : "";
        if (!key || body.value === undefined) {
          sendJson(res, 400, { error: "key and value are required" });
          return;
        }
        try {
          const out = setRuntimeConfigValue(state.db, key, body.value);
          sendJson(res, 200, { ok: true, key: out.key, value: redactSecret(out.key, out.value), source: "db" });
        } catch (e) {
          if (e instanceof ConfigError) {
            sendJson(res, 400, { error: e.message, code: e.code });
          } else {
            throw e;
          }
        }
        return;
      }
      // Phase AL (#111): GET /api/config/origin — the live origin
      // config, read-only. Admin-only: the old route
      // (zombiebd-copy/api.js:14067) was public, but its body was
      // only the server's own origin identity + connection
      // endpoints + tool names — the allowlist itself was never in
      // it. The allowlist is operator config (which origins the
      // server trusts), the same class as /api/transports and
      // /api/pusher-config, so it is not newly exposed to the
      // public. The handler gate above already 401s without auth;
      // requireAdmin adds 403 for a non-admin user. Fail-closed:
      // without a booted CORS module there is no config to report
      // (503, never an invented one). The body is the CORS
      // module's describe() — the route keeps no copy of the
      // allowlist — plus the server's own origin identity (name /
      // version / public URL, the old route's core; the URL falls
      // back to http://localhost:<PORT> exactly as the old code
      // did). No mutation exists on this path: POST falls through
      // to the 404 at the end of the handler, and the allowlist is
      // read once at boot from CORS_ALLOWED_ORIGINS — changing it
      // means changing that setting and restarting. No secret, no
      // IP, no provider or model name: allowed/refused/app_origin
      // are operator-typed origins, and the fixed rules are module
      // behavior, not data. The old route's tools list is
      // deliberately not carried over — GET /api/tools/manifest
      // already serves it.
      if (req.method === "GET" && url.pathname === "/api/config/origin") {
        if (!requireAdmin()) return;
        if (!state.cors) {
          sendJson(res, 503, { error: "cors-unavailable" });
          return;
        }
        const d = state.cors.describe();
        sendJson(res, 200, {
          ok: true,
          generated_at: new Date().toISOString(),
          server: {
            name: "ZombieCoder",
            version: VERSION,
            url: d.app_origin || "http://localhost:" + state.port,
          },
          allowed: d.allowed,
          app_origin: d.app_origin,
          refused: d.refused,
          rules: d.rules,
          source_key: "CORS_ALLOWED_ORIGINS",
          read_only: true,
        });
        return;
      }
      // Phase AM (#112): GET /api/config/mcp — the live MCP
      // connection config, read-only. The old route
      // (zombiebd-copy/api.js:14103) was public — "MCP config for
      // remote clients", remote editors (VS Code, JetBrains, Cursor)
      // fetching name + transport/endpoints + tools + timeout — but
      // its body held no operator config. This route also reports
      // the live external-MCP server list (servers.json +
      // EXTERNAL_MCP_URLS, stdio and remote), which IS operator
      // config — remote peer URLs, connection status, errors — the
      // same class as /api/config/origin's allowlist, so it is
      // admin-only like /api/transports, /api/pusher-config and
      // /api/config/origin (requireAdmin: no key 401s above,
      // non-admin 403 admin-role-required). The public connection
      // info itself stays reachable without this route (GET / lists
      // the paths, /api/version, /api/tools/manifest); a public
      // variant needs the user's decision. Fail-closed: without a
      // booted CORS module there is no validated public origin to
      // report (503, never an invented one). The body is live state
      // only — the CORS module's app_origin for the public URL
      // (fallback http://localhost:<PORT> exactly as the old code),
      // the manifest's tool names from the same expression, and
      // mcpRegistry.getStatus() for servers (Phase AM scrubbed it
      // at the source: stdio rows carry url "stdio" and no script
      // path, remote URLs carry no userinfo, tokens never leave the
      // module). No mutation exists on this path: POST falls through
      // to the 404 at the end of the handler. The .zombie/ MCP config
      // files are deliberately not served: a stdio entry can hold an
      // absolute command path or env, and the live registry is the
      // only source this route reports.
      if (req.method === "GET" && url.pathname === "/api/config/mcp") {
        if (!requireAdmin()) return;
        if (!state.cors) {
          sendJson(res, 503, { error: "cors-unavailable" });
          return;
        }
        const d = state.cors.describe();
        const publicUrl = d.app_origin || "http://localhost:" + state.port;
        const parsed = new URL(publicUrl);
        const wsProtocol = parsed.protocol === "https:" ? "wss" : "ws";
        sendJson(res, 200, {
          ok: true,
          generated_at: new Date().toISOString(),
          name: "ZombieCoder",
          transport: {
            type: "http",
            url: publicUrl + "/mcp",
            connect: publicUrl + "/api/connect",
          },
          endpoints: {
            http: publicUrl,
            connect: publicUrl + "/api/connect",
            ws: wsProtocol + "://" + parsed.host,
          },
          tools: BUILTIN_TOOLS.map((t) => t.name).concat((state.mcpRegistry ? state.mcpRegistry.getAllTools() : []).map((t) => t.fullName)),
          timeout: MCP_TIMEOUT_MS,
          servers: state.mcpRegistry ? state.mcpRegistry.getStatus() : [],
          source_keys: ["mcp_servers"],
          read_only: true,
        });
        return;
      }
      // Phase AN (#124): GET /api/admin/ssot-status — the SSOT status,
      // read-only. The old route (zombiebd-copy/api.js:16513) was
      // admin-gated too, but it reported one global .zombie/SSOT.md with
      // autoGenerate: true and leaked two absolute paths (ssotPath,
      // scanDir). This gateway is multi-project, so the status is
      // per-project when ?project=<slug> is given (unknown slug 404s,
      // exactly like GET /api/ssot) and gateway-level alone otherwise —
      // and the project is named by its slug, never its directory (the
      // Phase R / Step 3 fingerprint rule). The body is the ssot-status
      // module's description — the route keeps no copy: the per-project
      // fields keep the old meanings (exists/size/modified/lines/
      // has_project_name/has_structure) plus the short hash GET /api/ssot
      // reports in its fingerprint, so the two routes agree. The honest
      // part is auto_ssot: auto-SSOT (#28) is still PARTIAL —
      // scanProject/buildTree/generateSSOT/refreshSSOT do not exist — so
      // auto_generate is false and the missing functions are named
      // instead of pretending the scan works; what exists is the read
      // side (readSSOT, context-pack layer 1, budget from the live
      // context_budget_ssot runtime value). Admin-only: SSOT status is
      // operator state about which projects have a truth file, the same
      // class as /api/config/mcp and /api/transports (requireAdmin: no
      // key 401s above, non-admin 403 admin-role-required). Fail-closed:
      // without a booted context pack there is no SSOT reader to report
      // (503, never an invented one). No mutation exists on this path:
      // POST falls through to the 404 at the end of the handler — a
      // refresh/regenerate endpoint is a decision for the user, not
      // something this route builds. No secret, no absolute path, no
      // real model name: the SSOT content itself is never returned,
      // only its status.
      if (req.method === "GET" && url.pathname === "/api/admin/ssot-status") {
        if (!requireAdmin()) return;
        if (!state.contextPack) {
          sendJson(res, 503, { error: "context-pack-unavailable" });
          return;
        }
        let runtime = null;
        try { runtime = getRuntimeConfig(state.db); } catch (_) { runtime = null; }
        const gateway = describeSsotGateway({ ssotBudget: runtime ? runtime.context_budget_ssot : undefined });
        const slug = url.searchParams.get("project");
        let project = null;
        if (slug) {
          const dir = await resolveProjectDir(slug);
          if (!dir) {
            sendJson(res, 404, { error: "project-not-found", hint: "pass ?project=<slug> of an existing project" });
            return;
          }
          project = describeProjectSsot(dir, slug);
        }
        sendJson(res, 200, {
          ok: true,
          generated_at: new Date().toISOString(),
          project: slug || null,
          ssot: project,
          auto_ssot: gateway.auto_ssot,
          context_pack: gateway.context_pack,
          file: gateway.file,
          read_only: true,
        });
        return;
      }
      if (req.method === "GET" && url.pathname === "/api/verify-session") {
        const token = url.searchParams.get("token") || "";
        const checked = state.auth.verifySession(token);
        sendJson(res, 200, { verified: checked.ok, user: checked.ok ? checked.user : null, reason: checked.ok ? undefined : checked.reason });
        return;
      }
      if (req.method === "POST" && url.pathname === "/api/normalize") {
        const body = await bodyOr400();
        if (body === null) return;
        if (body.raw === undefined || body.raw === null) {
          sendJson(res, 400, { error: "raw is required" });
          return;
        }
        if (body.format === "completion") {
          sendJson(res, 200, normalizeApiResponse(body.raw, body.model));
          return;
        }
        sendJson(res, 200, normalize(body.raw, { dialect: body.dialect, provider: body.provider }));
        return;
      }
      // ── Phase P: POST routes (wiring — the modules already exist).
      if (req.method === "POST" && url.pathname === "/api/mcp-remote/sync") {
        // Re-read the external MCP sources (servers.json + URLs) and
        // reconnect. The same loadAll() boot calls when configured.
        const loaded = await state.mcpRegistry.loadAll();
        sendJson(res, 200, { ok: true, servers: Array.isArray(loaded) ? loaded : [] });
        return;
      }
      // ── Phase T: remote MCP mutations (gaps #116/#117, admin-only).
      // MCP_ALLOW_PRIVATE_URLS=1 exists for tests and local development
      // only: it lets an add point at a loopback address. It never
      // relaxes the scheme check, and it must never be set on an
      // internet-facing server.
      if (req.method === "POST" && url.pathname === "/api/mcp-remote/add") {
        if (!requireAdmin()) return;
        const body = await bodyOr400();
        if (body === null) return;
        const out = await state.mcpRegistry.addRemoteServer(
          { name: body.name, url: body.url },
          { allowPrivate: process.env.MCP_ALLOW_PRIVATE_URLS === "1" },
        );
        if (!out.ok) {
          sendJson(res, 400, { error: out.error });
          return;
        }
        sendJson(res, 200, { ok: true, servers: out.servers });
        return;
      }
      if (req.method === "POST" && url.pathname === "/api/mcp-remote/remove") {
        if (!requireAdmin()) return;
        const body = await bodyOr400();
        if (body === null) return;
        const out = await state.mcpRegistry.removeRemoteServer(body.name);
        if (!out.ok) {
          sendJson(res, out.error === "remote-not-found" ? 404 : 400, { error: out.error });
          return;
        }
        sendJson(res, 200, { ok: true, servers: out.servers });
        return;
      }
      // ── Phase AA: git runtime sync (gap #45, admin-only). The body
      // selects what to sync; anything else is a 400. URLs come from
      // the env (GIT_*_URL) — never from the body, so a caller cannot
      // point the server at an arbitrary remote. A failed sync writes
      // nothing new (the module downloads everything before any write),
      // and no response ever holds a URL or a file path.
      if (req.method === "POST" && url.pathname === "/api/admin/git-sync") {
        if (!requireAdmin()) return;
        const body = await bodyOr400();
        if (body === null) return;
        const allowed = ["skills", "instructions", "personas"];
        const unknown = Object.keys(body).filter((k) => !allowed.includes(k));
        if (unknown.length) {
          sendJson(res, 400, { error: "unknown-key", keys: unknown });
          return;
        }
        const selection = {};
        for (const k of allowed) if (body[k] === true) selection[k] = true;
        if (!Object.keys(selection).length) {
          sendJson(res, 400, { error: "nothing-selected", hint: "pass skills, instructions or personas as true" });
          return;
        }
        const out = await state.gitRuntime.sync(selection);
        if (out.ok) {
          sendJson(res, 200, { ok: true, results: out.results });
          return;
        }
        const reasons = Object.values(out.results || {})
          .map((r) => r && r.reason)
          .filter(Boolean);
        const first = reasons[0] || out.reason || "git-sync-failed";
        const status =
          reasons.length > 0 && reasons.every((r) => GIT_SYNC_CONFIG_REASONS.has(r)) ? 400 : 502;
        sendJson(res, status, { ok: false, error: first, results: out.results });
        return;
      }
      if (req.method === "POST" && url.pathname === "/api/set-working-dir") {
        const body = await bodyOr400();
        if (body === null) return;
        // The dir comes from a project slug (resolved under the projects
        // root) or an absolute path — and an absolute path must stay under
        // the projects root (the origin gate: a client must not bind a
        // session to an arbitrary server folder).
        let dir = null;
        if (body.project) {
          dir = await resolveProjectDir(body.project);
          if (!dir) {
            sendJson(res, 404, { error: "project-not-found", hint: "pass project=<slug> of an existing project" });
            return;
          }
        } else if (body.workingDir) {
          const root = state.projectsRoot || "";
          const resolved = path.resolve(String(body.workingDir));
          if (!root || (resolved !== root && !resolved.startsWith(root + path.sep))) {
            sendJson(res, 403, { error: "working-dir-outside-projects" });
            return;
          }
          dir = resolved;
        } else {
          sendJson(res, 400, { error: "project or workingDir is required" });
          return;
        }
        const session = state.sessions.ensureSessionForDir({
          workingDir: dir,
          sessionId: body.sessionId || undefined,
          clientId: user.id,
          editor: "api",
          ip: req.socket && req.socket.remoteAddress ? req.socket.remoteAddress : "",
        });
        if (!session) {
          // Phase AO: ensureSessionForDir refuses (null) when the
          // named session belongs to someone else — answer 404, the
          // same as a missing session.
          sendJson(res, 404, { error: "session-not-found", id: body.sessionId });
          return;
        }
        sendJson(res, 200, { ok: true, session: stripSession(session) });
        return;
      }
      if (req.method === "POST" && url.pathname === "/api/v1/anti-dote") {
        const body = await bodyOr400();
        if (body === null) return;
        const input = typeof body.input === "string" ? body.input : lastUserInput(body.messages);
        if (!input || !input.trim()) {
          sendJson(res, 400, { error: "no mission input" });
          return;
        }
        // The monitor runs the mission and verifies it against the goal
        // contract (monitoring mode: it never blocks the mission).
        const result = await antiDoteMonitor(async (text, opts) => {
          const out = await handleMission({ input: text, budget: opts && opts.budget });
          return { ...out.body, success: out.status === 200 };
        }, input, { budget: body.budget });
        sendJson(res, 200, result);
        return;
      }
      if (req.method === "POST" && url.pathname === "/api/workspace") {
        const body = await bodyOr400();
        if (body === null) return;
        const root = state.projectsRoot || "";
        const resolved = path.resolve(String(body.path || ""));
        if (!body.path || !root || (resolved !== root && !resolved.startsWith(root + path.sep))) {
          sendJson(res, 403, { error: "workspace-outside-projects" });
          return;
        }
        const ensured = ensureServerWorkspace(resolved);
        const id = registerWorkspace(resolved);
        // The returned paths are absolute server paths (a leak), so only
        // the workspace name + the created count leave the server.
        sendJson(res, 200, {
          ok: true,
          workspace: path.basename(resolved),
          id,
          created: Array.isArray(ensured.created) ? ensured.created.length : 0,
          seeded: ensured.seeded,
        });
        return;
      }
      if (req.method === "POST" && url.pathname === "/api/syllabus") {
        const body = await bodyOr400();
        if (body === null) return;
        const dir = await resolveProjectDir(body.project);
        if (!dir) {
          sendJson(res, 404, { error: "project-not-found", hint: "pass project=<slug> of an existing project" });
          return;
        }
        const ensured = ensureSyllabus(dir, { agents: state.pool });
        sendJson(res, 200, {
          ok: true,
          project: body.project,
          created: ensured.created,
          syllabus: readSyllabus(dir),
        });
        return;
      }
      if (req.method === "POST" && url.pathname === "/api/input") {
        const body = await bodyOr400();
        if (body === null) return;
        const input = typeof body.input === "string" ? body.input : "";
        if (!input.trim()) {
          sendJson(res, 400, { error: "input is required" });
          return;
        }
        // The web interpreter classifies the input and routes it to a
        // delegate (chat / project_create / stream). Phase S: web search
        // has a real adapter (gap #46, DuckDuckGo HTML) — a search
        // failure throws inside runWebSearch, which records it as
        // searchError, and the chat reply still arrives.
        // Phase R: the context pack (which project's SSOT/syllabus/memory)
        // + the client heartbeat.
        const contextCtx = await resolveContextCtx(body, user);
        if (state.contextPack) state.contextPack.updateClientHeartbeat(user ? user.id : "", user ? user.name : "");
        let out;
        try {
          out = await webInterpreter.interpret({
            channel: webInterpreter.WEB_CHANNEL,
            input,
            history: body.history,
            system: body.system,
            tools: body.tools,
            stream: body.stream === true,
            delegates: {
              createProject: (spec) => state.workingDir.createProject(spec),
              webSearch: async (query) => {
                if (!state.webSearch) throw new Error("no web search adapter");
                // Phase T: the result cap is a runtime knob (web_search_max_results).
                let maxResults;
                try { maxResults = getRuntimeValue(state.db, "web_search_max_results"); } catch (_) { maxResults = undefined; }
                // Phase W (#7): the same user asking the same query again
                // gets the cached results — no second trip to the engine.
                // Anonymous input never touches the cache (no user to
                // namespace it under); a cache miss or failure just means
                // a live search, never an error.
                const userId = user && user.id ? String(user.id) : "";
                const cacheKey = "web-search:" + query + ":" + (maxResults === undefined ? "default" : String(maxResults));
                if (userId && state.userCache) {
                  const cached = state.userCache.get(userId, cacheKey);
                  if (Array.isArray(cached)) return cached;
                }
                const searched = await state.webSearch.search(query, maxResults === undefined ? undefined : { maxResults });
                if (searched.searchError) throw new Error(searched.searchError);
                if (userId && state.userCache && Array.isArray(searched.results)) {
                  state.userCache.set(userId, cacheKey, searched.results);
                }
                return searched.results;
              },
              // Phase Q: the delegates get the usage context (route + user).
              // Phase R: and the context pack (which project's SSOT/syllabus/memory).
              chat: (args) => webChatReply(args, { route: "input", userId: user ? user.id : "" }, contextCtx),
              streamChat: (args) => streamWebTokens(args, { route: "input", userId: user ? user.id : "" }, contextCtx),
            },
          });
        } catch (e) {
          if (e instanceof webInterpreter.WebSurfaceError) {
            sendJson(res, 400, { error: e.message });
            return;
          }
          const msg = e && e.message ? e.message : String(e);
          if (SAFE_REASONS.has(msg)) {
            sendJson(res, 503, { error: msg });
            return;
          }
          throw e;
        }
        if (out && out.stream && typeof out.stream[Symbol.asyncIterator] === "function") {
          res.writeHead(200, {
            ...trustHeaders(),
            "content-type": "text/event-stream",
            "cache-control": "no-cache",
            connection: "keep-alive",
            "x-accel-buffering": "no",
          });
          try {
            const inputTap = sseWire.open({ route: "web-input" });
            for await (const frame of out.stream) {
              if (frame && frame.type === "done") break;
              inputTap.emitFrame(frame, { event: "chunk" });
              res.write("data: " + JSON.stringify(frame) + "\n\n");
            }
            inputTap.emitRaw("[DONE]", { event: "done" });
            inputTap.close();
            res.write("data: [DONE]\n\n");
          } catch (e) {
            // A delegate failure mid-stream ends the stream with an error
            // event (never hangs the client on an open SSE connection).
            // The error body must be the OpenAI object shape: a bare
            // string here rejects the whole stream in a typed client.
            const msg = e && e.message ? e.message : String(e);
            const errBody = openaiErrorBody("server_error", SAFE_REASONS.has(msg) ? msg : "provider-failed", "server_error", null);
            const errTap = sseWire.open({ route: "web-input" });
            errTap.emitFrame(errBody, { event: "error" });
            errTap.close();
            res.write("event: error\ndata: " + JSON.stringify(errBody) + "\n\n");
          }
          res.end();
          return;
        }
        // A project_create result carries the working dir (an absolute
        // server path) — only the name + id leave the server.
        if (out && out.project && out.project.workingDir) {
          out = { ...out, project: { name: out.project.name, projectId: out.project.projectId } };
        }
        sendJson(res, 200, out);
        return;
      }
      sendJson(res, 404, { error: "not-found", path: url.pathname });
    })().catch((e) => {
      // The outer 500 never sends the error text (gap: L1 — e.message can
      // hold a file path). The detail is logged server-side; the client
      // gets a fixed code.
      console.error("[API] unhandled: " + (e && e.message ? e.message : String(e)));
      try {
        sendJson(res, 500, { error: "internal-error" });
      } catch (ignored) {
        // Response already gone; nothing left to send.
      }
    });
  };
}

// One handler, shared by every transport: the adapter binds it to the
// TCP listener and (when enabled) to the UDS socket, so both serve the
// same routes under the same auth gate. createServer() stays as the
// thin wrapper for callers that only need a listening server.
function createServer() {
  return http.createServer(createHttpHandler());
}

// ─── Boot ──────────────────────────────────────────────────────────────
async function main() {
  const t0 = Date.now();
  console.log("[BOOT] ZombieCoder thin api.js v" + VERSION + " — starting");

  bootStep("env", () => {
    try {
      loadProcessEnv();
    } catch (e) {
      return ".env not loaded (" + (e && e.message ? e.message : String(e)) + ")";
    }
    return "PORT=" + (process.env.PORT || DEFAULTS.PORT);
  });

  const paths = {};
  bootStep("paths", () => {
    // Phase X (#10): the env-aware project root — APP_ROOT wins, else the
    // checkout. The setup dir, DATA_DIR and friends all hang off this one
    // root, so a test gateway writes its editor config into its temp dir.
    paths.appRoot = resolveRuntimePaths(process.env).appRoot;
    // Phase AE (#68): the UDS candidates are resolved once here, from
    // the single resolver against appRoot — the "setup" step and the
    // transport adapter both read this list, never recompute it.
    paths.udsPaths = collectUdsPaths(process.env, paths.appRoot);
    const dataDir = process.env.DATA_DIR
      ? path.resolve(process.env.DATA_DIR)
      : path.join(APP_ROOT, "data");
    paths.dataDir = dataDir;
    paths.dbPath = path.join(dataDir, "models.db");
    // Phase W (#7): the cache dir follows the same rule as lib/env.js
    // resolveRuntimePaths — CACHE_DIR env wins, a relative value resolves
    // against APP_ROOT, otherwise <root>/cache.
    paths.cacheDir = process.env.CACHE_DIR
      ? path.resolve(APP_ROOT, process.env.CACHE_DIR)
      : path.join(APP_ROOT, "cache");
    // Phase AC (#60): the lock log dir — LOCK_DIR env wins, a relative
    // value resolves against APP_ROOT, otherwise <dataDir>/locks (the
    // old default: DATA_DIR/locks).
    paths.lockDir = process.env.LOCK_DIR
      ? path.resolve(APP_ROOT, process.env.LOCK_DIR)
      : path.join(dataDir, "locks");
    paths.schemaPath = path.join(APP_ROOT, "lib", "foundation", "db-schema.sql");
    paths.agentsDir = path.join(APP_ROOT, "agent");
    paths.personasDir = path.join(APP_ROOT, "lib", "foundation", "personas");
    paths.ethicsPath = path.join(APP_ROOT, "lib", "foundation", "ethics-rules.json");
    for (const p of [paths.schemaPath, paths.ethicsPath]) {
      if (!fs.existsSync(p)) throw new Error("missing file: " + p);
    }
    for (const d of [paths.agentsDir, paths.personasDir]) {
      if (!fs.existsSync(d)) throw new Error("missing dir: " + d);
    }
    return "data=" + dataDir;
  });

  // Phase X (#10): auto-setup — create/merge the six .zombie
  // editor config files under the project root. Only needs APP_ROOT +
  // identity, so it runs right after "paths". Never crashes boot: the
  // module reports every failure per file, and anything unexpected here
  // is caught, logged, and boot continues without the config.
  bootStep("setup", () => {
    try {
      let identity = null;
      try {
        identity = getIdentity();
      } catch (_) {
        identity = null;
      }
      const setup = createAutoSetup({
        projectDir: paths.appRoot,
        identity,
        appUrl: process.env.APP_URL || "",
        port: Number(process.env.PORT || DEFAULTS.PORT),
        udsPath: paths.udsPaths[0] || undefined,
      });
      const results = setup.autoSetupConfig();
      setup.printSetupReport(results);
      state.setup = results;
      const failed = results.filter((r) => {
        const a = String(r.action || "");
        return a.endsWith("-failed") || a === "corrupt" || a === "refused";
      }).length;
      return results.length + " items, " + failed + " failed";
    } catch (e) {
      const msg = e && e.message ? e.message : String(e);
      console.error("[BOOT] setup      skipped: " + msg);
      return "skipped (" + msg + ")";
    }
  });

  bootStep("db", () => {
    fs.mkdirSync(paths.dataDir, { recursive: true });
    state.db = new DatabaseSync(paths.dbPath);
    // Schema BEFORE boot(): boot() reads the models/providers tables
    // before seedAgents() applies the schema, so a fresh DB would fail
    // there. CREATE TABLE IF NOT EXISTS makes this safe to repeat.
    state.db.exec(fs.readFileSync(paths.schemaPath, "utf8"));
    // providers.is_default: CREATE TABLE IF NOT EXISTS only covers a
    // fresh file, so an older database gets the column here — the same
    // boot step that owns every other schema guarantee.
    ensureIsDefaultColumn(state.db);
    setDatabase(state.db);
    // Phase Y (#20): the provider-key store lives next to the DB
    // (0600 file). Configure it before anything encrypts or decrypts
    // a provider key; tests use fresh temp DATA_DIRs, so no key file
    // is ever shared across boots.
    secretStore.configure(path.join(paths.dataDir, ".provider-keys.key"));
    // Phase Q: usage tables (stats + request/session log + tool overrides).
    state.usage = createUsageTracker(state.db);
    // Phase R: the context pack (SSOT + syllabus + agent memory + clients).
    state.contextPack = createContextPack({ db: state.db, dataDir: paths.dataDir });
    // Phase S: the web search adapter (DuckDuckGo HTML; WEB_SEARCH_URL
    // overrides the endpoint, e.g. in tests — unset means DuckDuckGo).
    state.webSearch = createWebSearch({ baseUrl: process.env.WEB_SEARCH_URL || undefined });
    // Phase W: the cross-session user cache (gap #7). The dir is created
    // here, so the cache exists from the first request; TTL and max
    // entries come from the env SSOT (CACHE_TTL / CACHE_MAX_ENTRIES).
    fs.mkdirSync(paths.cacheDir, { recursive: true });
    state.userCache = createUserCache({ cacheDir: paths.cacheDir });
    // Phase AA: git runtime download (gap #45). No download happens at
    // boot — the factory only reads the env URLs; the admin route
    // triggers a sync on demand, so a dead remote can never break boot.
    // The skills dir is the gateway's own skills/ under the app root
    // (where _instructions.md already lives).
    state.gitRuntime = createGitRuntime({ skillsDir: path.join(paths.appRoot, "skills") });
    // Phase AC: the lock log (gap #60). The dir is created here so the
    // log exists from the first request; stale threshold, max/day and
    // retention come from the env SSOT (LOCK_STALE_MS /
    // LOCK_MAX_PER_DAY / LOCK_RETAIN_DAYS). Writes are best-effort —
    // a failed log write never breaks a request.
    fs.mkdirSync(paths.lockDir, { recursive: true });
    state.lockLog = createLockLog({ lockDir: paths.lockDir });
    // Phase AP (D-04): the admin-routes module tracks disabled models
    // in a Set; seed it from the DB so a restart does not forget a
    // disable made through POST /api/admin/models.
    try {
      for (const r of state.db.prepare("SELECT provider, name FROM models WHERE enabled = 0").all()) {
        adminDisabledModels.add(r.provider + "::" + r.name);
      }
    } catch (_) {
      // models.enabled missing on an old DB — nothing disabled.
    }
    return "models.db ready + usage tables ready + context pack ready + web search ready + user cache ready + git runtime ready + lock log ready";
  });

  bootStep("retention", () => {
    // Phase AR (audit D-09): one pass at boot, then every 24h. Bounds
    // are re-read from the config SSOT on every pass, so an admin
    // change applies without a restart. A failure here never breaks
    // boot — runDbRetention reports errors instead of throwing — and
    // the timer is unref'd so it never keeps the process alive.
    const runOnce = () => {
      let runtime = null;
      try { runtime = getRuntimeConfig(state.db); } catch (_) { runtime = null; }
      return runDbRetention({
        db: state.db,
        logDays: runtime ? runtime.retention_log_days : undefined,
        memoryDays: runtime ? runtime.retention_agent_memory_days : undefined,
        maxEntries: runtime ? runtime.agent_memory_max_entries : undefined,
        userCache: state.userCache,
      });
    };
    const first = runOnce();
    const timer = setInterval(() => {
      try { runOnce(); } catch (_) { /* a pass never throws; belt-and-braces */ }
    }, RETENTION_INTERVAL_MS);
    if (typeof timer.unref === "function") timer.unref();
    return "sessions=" + first.sessions + " request_log=" + first.requestLog +
      " session_log=" + first.sessionLog + " agent_memory_rows=" + first.agentMemoryRows +
      " agent_memory_entries=" + first.agentMemoryEntries + " user_cache=" + first.userCache +
      (first.errors.length ? " errors=" + first.errors.length : "") + " interval=24h";
  });

  bootStep("seed", () => {
    // Phase Y (#20): the runtime list is env providers PLUS the DB
    // rows the admin saved (merge rule: env wins for an id env defines;
    // a DB-only id comes from its DB row). Merging BEFORE boot() matters:
    // boot() seeds models from this list, and seedModels prunes stale
    // model rows — a DB-saved provider merged after boot would lose its
    // models on every restart. The list is built in exactly one place
    // (buildEnvProviders), shared with the admin sync route.
    const mergedProviders = mergeProviders(
      buildEnvProviders(process.env),
      loadDbProviders({ db: state.db }),
    );
    // Runtime-sync imports must survive this seed: union the provider list
    // with the models.db rows already imported for the same provider, so
    // seedModels refreshes them instead of pruning them as stale.
    let providers = mergedProviders;
    try {
      const dbModelRows = state.db
        .prepare("SELECT provider, name, api_model FROM models")
        .all();
      providers = unionModelRows(mergedProviders, dbModelRows);
    } catch (_) {
      providers = mergedProviders;
    }
    const result = boot({
      db: state.db,
      providers,
      agents: {
        schemaPath: paths.schemaPath,
        agentsDir: paths.agentsDir,
        personasDir: paths.personasDir,
        ethicsPath: paths.ethicsPath,
      },
    });
    state.served = result.servedModels;
    // First run: record the env default in providers.is_default so the
    // value the operator configured is visible in the DB and the admin
    // panel can override it. The marker stays "env", so a later env edit
    // still wins until an admin writes the flag.
    const seededDefault = seedDefaultProvider({ db: state.db, env: process.env });
    return "models=" + result.modelsSeeded + " stale=" + result.staleModelsDeleted +
      " agents=" + result.agentsSeeded +
      " rules=" + result.rulesSeeded + " served=" + state.served.length +
      " default=" + (seededDefault.id || "priority-order");
  });

  bootStep("services", () => {
    // Phase AT: service groups (audio / video / image) are seeded from
    // lib/service-mapping.js — the single source of truth for which
    // models serve which non-chat service. The seed inserts missing
    // services and re-feeds seed mappings from evidence (image:
    // supports_media = 1); it never overwrites an admin's mapping.
    // Runs after "seed" because the evidence lives in the models table.
    const result = seedServiceGroups(state.db);
    return "seeded mappings added=" + result.added + " removed=" + result.removed;
  });

  bootStep("agents-repair", () => {
    // Phase AP (DB-first, audit D-03): the seed above inserts missing
    // agent rows only and never repairs. The known corruption — a row
    // whose persona is the expertise text — is repaired here, from the
    // agent files. It never touches model or priority: those are the
    // admin's. A repair failure never breaks the boot; the row stays
    // as-is and the log says so.
    const result = syncAgentPersonas(state.db, loadAgentFiles(), {
      log: (level, event, fields) => console.log("[BOOT] agents-repair " + level + " " + event + " " + JSON.stringify(fields || {})),
    });
    if (!result.ok) return "repair skipped (" + (result.error || "unknown") + ")";
    return "inserted=" + result.inserted + " repaired=" + result.repaired + " kept=" + result.kept;
  });

  bootStep("notes", () => {
    initNoteStore();
    return "note-store ready";
  });

  bootStep("runtime-snapshot", () => {
    // Phase BA: the runtime boot config snapshot lives in the gateway
    // database, insert-only. An existing row is kept by later boots.
    const saved = saveBootSnapshotOnce(state.db, collectBootSnapshot(process.env));
    return saved.inserted
      ? "stored " + saved.key + " (insert-only)"
      : "existing " + saved.key + " kept (never overwritten)";
  });

  bootStep("auth", () => {
    state.auth = createAuth({ db: state.db });
    // Phase AY seed rule: default admin + default user accounts are
    // created ONLY when missing (identity = email, values from ENV
    // over the lib/env.js DEFAULTS SSOT; an empty env value counts
    // as unset). An existing account is never changed — a changed
    // password survives every boot. Passwords are stored scrypt-
    // hashed; the plaintext is never logged.
    const seedValue = (key) => {
      const v = process.env[key];
      return typeof v === "string" && v.trim() ? v : DEFAULTS[key];
    };
    const seeded = state.auth.seedDefaultAccounts([
      { name: "admin", role: "admin", email: seedValue("ADMIN_EMAIL"), password: seedValue("ADMIN_PASSWORD") },
      { name: "user", role: "user", email: seedValue("DEFAULT_USER_EMAIL"), password: seedValue("DEFAULT_USER_PASSWORD") },
    ]);
    const createdAdmin = seeded.find((a) => a.role === "admin" && a.created);
    if (createdAdmin && createdAdmin.apiKey) {
      // Created on this boot only: the admin key is shown once, here,
      // and never again. It is stored as a hash.
      console.log("[BOOT] auth        default admin created — SAVE THIS KEY, it is shown once:");
      console.log("[BOOT] auth        ADMIN_API_KEY=" + createdAdmin.apiKey);
    }
    // Lockout guard: if seeding was skipped (invalid env values) and
    // no user exists at all, fall back to the Phase M first-boot
    // admin so the gateway is never left with nobody able to log in.
    const anyUser = state.db.prepare("SELECT COUNT(*) AS n FROM users").get();
    if (!anyUser || anyUser.n === 0) {
      const fallback = state.auth.seedAdminUser();
      if (fallback.created) {
        console.warn("[BOOT] auth        WARNING: default-account seed was skipped; created a key-only admin instead — check ADMIN_EMAIL/ADMIN_PASSWORD");
        console.log("[BOOT] auth        ADMIN_API_KEY=" + fallback.apiKey);
      }
    }
    const defaultsActive = state.auth.defaultPasswordAccounts();
    for (const account of defaultsActive) {
      console.warn(
        "[BOOT] auth        WARNING: default password still active for " +
        account.role + " account " + (account.email || account.id) +
        " — change it now (admin panel or POST /api/auth/change-password)",
      );
    }
    const created = seeded.filter((a) => a.created).length;
    return "default accounts seeded=" + created +
      " default-password warnings=" + defaultsActive.length;
  });

  bootStep("connect", () => {
    // Phase V (#132): the keyless flag is read once, at boot, from the
    // server-side env (DB-then-env convention). Never from client input.
    // Missing/invalid -> true (fail-closed: keyless sessions stay off).
    let raw = "";
    try {
      raw = resolveSetting("CONNECT_REQUIRE_API_KEY", { db: state.db, allowEmpty: true }).value;
    } catch (_) {
      raw = "";
    }
    state.connectRequireApiKey = parseConnectRequireApiKey(raw);
    return "CONNECT_REQUIRE_API_KEY=" + state.connectRequireApiKey;
  });

  // Phase AD (#62): CORS origin allowlist — read once, at boot, from
  // the server-side env (DB-then-env convention, same as connect).
  // Empty = deny all non-loopback cross-origin requests. A "*" entry is
  // refused, never honored — the refused entries are warned about and
  // the server still boots with the safe subset.
  bootStep("cors", () => {
    let raw = "";
    let appUrl = "";
    try {
      raw = resolveSetting("CORS_ALLOWED_ORIGINS", { db: state.db, allowEmpty: true }).value;
    } catch (_) {
      raw = "";
    }
    try {
      appUrl = resolveSetting("APP_URL", { db: state.db, allowEmpty: true }).value;
    } catch (_) {
      appUrl = "";
    }
    state.cors = createCors({ allowedOrigins: raw, appUrl });
    if (state.cors.refused.length) {
      console.warn("[CORS] refused allowlist entries (never honored): " + state.cors.refused.join(", "));
    }
    return "cors allowlist ready (" + state.cors.allowed.length + " origins" +
      (state.cors.appOrigin ? " + app url" : "") +
      (state.cors.refused.length ? ", " + state.cors.refused.length + " refused" : "") + ")";
  });

  // Phase AE (#68): the transport adapter — one place that binds every
  // transport (TCP listener, WS upgrade on it, optional UDS socket) and
  // applies the shared gates. The HTTP handler itself is attached in
  // main(), after createServer(); this step only builds the adapter
  // from the pieces that exist at boot (the CORS gate, the resolved
  // UDS paths, the opt-in flag). UDS stays off unless
  // TRANSPORT_UDS_ENABLED says yes — fail-closed, and the open
  // bind-vs-remove decision is NOT decided here.
  bootStep("transport", () => {
    let raw = "";
    try {
      raw = resolveSetting("TRANSPORT_UDS_ENABLED", { db: state.db, allowEmpty: true }).value;
    } catch (_) {
      raw = "";
    }
    if (!raw) raw = process.env.TRANSPORT_UDS_ENABLED || DEFAULTS.TRANSPORT_UDS_ENABLED || "";
    state.transport = createTransportAdapter({
      cors: state.cors,
      udsPaths: paths.udsPaths,
      udsEnabled: raw,
    });
    return state.transport.describeLine();
  });

  // Phase AF (#72): the in-house SSE pusher — the local equivalent of
  // the old Pusher.com client (same five function names, same channel
  // and events, delivered to authenticated local subscribers instead
  // of api-<cluster>.pusher.com). Caps are env SSOT (lib/env.js
  // DEFAULTS), read the same way as the transport flag above.
  bootStep("pusher", () => {
    let maxSub = "";
    let maxQ = "";
    try {
      maxSub = resolveSetting("PUSHER_MAX_SUBSCRIBERS", { db: state.db, allowEmpty: true }).value;
    } catch (_) {
      maxSub = "";
    }
    try {
      maxQ = resolveSetting("PUSHER_MAX_QUEUE", { db: state.db, allowEmpty: true }).value;
    } catch (_) {
      maxQ = "";
    }
    if (!maxSub) maxSub = process.env.PUSHER_MAX_SUBSCRIBERS || DEFAULTS.PUSHER_MAX_SUBSCRIBERS || "";
    if (!maxQ) maxQ = process.env.PUSHER_MAX_QUEUE || DEFAULTS.PUSHER_MAX_QUEUE || "";
    state.pusher = createPusher({
      sanitize: sanitizeAnswer,
      maxSubscribers: Number(maxSub),
      maxQueue: Number(maxQ),
    });
    return "pusher ready (in-house SSE, channel mission-barisal)";
  });

  bootStep("health", () => {
    state.health = createProviderHealth({});
    // Phase Y (#20): the provider admin needs the DB + health ledger.
    state.providerAdmin = createProviderAdmin({ db: state.db, health: state.health });
    // Boot-time live catalog sync (async, never blocks listen): every
    // provider with valid credentials imports its full v1 model list into
    // models.db, and the served catalog is recomputed. A failed probe
    // leaves the env/admin seed in place. PROVIDER_BOOT_SYNC=false skips.
    if (String(process.env.PROVIDER_BOOT_SYNC || "").toLowerCase() !== "false") {
      setImmediate(() => {
        Promise.resolve(state.providerAdmin.syncProviders({}))
          .then((out) => {
            syncAgentMap();
            refreshServed();
            console.log("[BOOT] catalog-sync ok changed=" + (out && out.changed ? out.changed : 0) +
              " served=" + (state.served || []).length);
          })
          .catch((e) => {
            console.warn("[BOOT] catalog-sync skipped: " + (e && e.message ? e.message : e));
          });
      });
    }
    return "provider health ledger ready + provider admin ready";
  });

  bootStep("pool", () => {
    const loaded = loadPersonas(paths.personasDir);
    state.pool = loaded.pool;
    state.personas = loaded.byId;
    return state.pool.length + " personas";
  });

  // Phase O (API integration): create the singletons the new routes read.
  // Nothing here touches the network or a provider — these are local
  // registries, stores and managers.
  bootStep("integrate", () => {
    // Phase AC (#60): the session registry finally gets a real lock
    // log instead of its default no-op — session creation is recorded
    // in the daily lock files (read back by GET /api/locks, Phase AJ
    // gap #96).
    state.sessions = createSessionRegistry({
      dataDir: paths.dataDir,
      writeLockLog: (entry) => state.lockLog && state.lockLog.writeLockLog(entry),
      // VERIFY-E2E fix (2026-12-06): the registry's defaults left every
      // session's metadata.system_identity an empty object — the identity
      // was never wired in, so an archived session could not say which
      // system produced it (the module's own comment promises it does).
      // Same pattern as modules/project-memory.js.
      identityMetadata,
      systemIdentityCore: () => {
        try { return getIdentity(); } catch (_) { return {}; }
      },
    });
    state.sessionStore = new SessionStore({ archiveDir: path.join(paths.dataDir, "sessions") });
    state.mcpRegistry = createMcpRegistry(state.db);
    state.mcp = state.mcpRegistry;
    const projectsRoot = path.join(paths.dataDir, "projects");
    fs.mkdirSync(projectsRoot, { recursive: true });
    state.projectsRoot = projectsRoot;
    state.workingDir = createWorkingDirManager({ root: projectsRoot, fs: createNodeFsSeam() });
    // Project memory uses the gateway DB. Only readState is wired (safe);
    // recent/search trigger a legacy-file migration and are NOT called
    // from a GET, so a read can never delete user files.
    state.projectMemory = createProjectMemory({ db: state.db });
    try {
      state.identity = getIdentity();
    } catch (e) {
      state.identity = null;
    }
    state.startedAt = new Date().toISOString();
    return "sessions + mcp + working-dir + project-memory + identity" +
      (state.identity ? "" : " (identity.json missing — /identity 503s)");
  });

  // MCP registry: rows live in the gateway DB (`mcp_servers`). Read them
  // into memory without a network call; connect is explicit. The direct
  // context7 import is seeded once when the table has no such row.
  // Fail-soft: a load error never poisons boot.
  try {
    const tMcp = Date.now();
    const haveContext7 = state.mcpRegistry.listServers().some((s) => s.name === "context7");
    if (!haveContext7) {
      state.mcpRegistry.importServer({
        name: "context7",
        url: "https://mcp.context7.com/mcp",
        transport: "http",
        source: "seed",
      });
    }
    const loaded = state.mcpRegistry.loadAll();
    bootLog("mcp", "ok", loaded.length + " servers in DB", Date.now() - tMcp);
  } catch (e) {
    bootLog("mcp", "WARN", (e && e.message ? e.message : String(e)) + " — continuing", 0);
  }
  // Phase AV: restore the facebook-ads MCP child when the connector
  // store says it is connected — the token comes from the DB, never
  // from servers.json or .env. Fail-soft; the admin route reports
  // the state and a connect/disconnect restarts the child.
  try {
    const tAv = Date.now();
    const avNote = await connectors.bootConnect(state.db, state.mcpRegistry, APP_ROOT, (m) => bootLog("connectors", "WARN", m, 0));
    bootLog("connectors", "ok", avNote, Date.now() - tAv);
  } catch (e) {
    bootLog("connectors", "FAIL", (e && e.message ? e.message : String(e)) + " — continuing without connectors", 0);
  }

  state.host = process.env.BIND_HOST || DEFAULTS.BIND_HOST;
  state.port = Number(process.env.PORT || DEFAULTS.PORT);
  if (!Number.isFinite(state.port) || state.port <= 0) {
    throw new Error("invalid PORT: " + process.env.PORT);
  }
  // Phase AE (#68): the adapter owns the listeners. The HTTP handler
  // is built once and shared by TCP and (when enabled) UDS; the WS
  // upgrade goes through the adapter's origin gate, then the same
  // auth-first upgrade handler as before (Phase U).
  const httpHandler = createHttpHandler();
  const server = http.createServer(httpHandler);
  state.transport.attach(server, {
    httpHandler,
    wsUpgradeHandler: createWebSocketUpgradeHandler({
      authenticate: (headers) => state.auth.authenticate(headers),
      resolveWorkingDir: (user, slug) => resolveWsWorkingDir(user, slug),
      executeMcpTool: (workingDir, tool, args) => executeWsMcpTool(workingDir, tool, args),
      streamChat: (msg, user, onDelta) => streamWsChat(msg, user, onDelta),
    }),
  });
  const bound = await state.transport.listen(server, { host: state.host, port: state.port });
  bootLog("listen", "ok", "http://" + state.host + ":" + state.port +
    (bound.uds ? " + uds " + bound.uds : " (uds off)") +
    " — GET /health, POST /v1/chat/completions, POST /v1/completions, POST /v1/embeddings, POST /v1/audio/*, POST /mcp, POST /api/chat/upload, POST /v1/mission", Date.now() - t0);
  console.log("[BOOT] auth: on — /health and / are public; all other routes need a Bearer session or x-api-key.");
  return server;
}

if (require.main === module) {
  main().catch((e) => {
    console.error("[BOOT] stopped: " + (e && e.message ? e.message : String(e)));
    process.exit(1);
  });
}

module.exports = { main, createServer, createHttpHandler, handleChat, handleChatStream, handleMission, handleConnect, connectFileRefused, parseConnectRequireApiKey, callModel, callModelStream, runChatLoop, state, stripAgent };
