#!/usr/bin/env node
/**
 * Verifies the admin surface end to end:
 *   R1  login page is email+password only, no API-key field, no invalid-credential text
 *   R2  admin@gmail.com / 105585 and user@example.com / 105585 log in with the right roles
 *   R3  every /admin sidebar view is backed by a live API endpoint (Memory uses /api/memory)
 *   R4  the runtime serves the panel, never depends on it, and the panel is API-connected
 *   R5  the runtime reads no document/*.md as logic; SQLite schema owns the data
 *
 * Usage: node scripts/verify-admin-api.js R1|R2|R3|R4|R5|ALL
 * Exit code 0 only when every requested check passes.
 */
"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { DatabaseSync } = require("node:sqlite");

const ROOT = path.resolve(__dirname, "..");
const BASE = process.env.ZC_BASE || "http://127.0.0.1:5050";
const ADMIN = { email: "admin@gmail.com", password: "105585" };
const USER = { email: "user@example.com", password: "105585" };
const MEMORY_PROJECT = "zombiecoder";

let failures = 0;
function ok(cond, message) {
  if (cond) {
    console.log("  PASS " + message);
    return true;
  }
  failures += 1;
  console.log("  FAIL " + message);
  return false;
}
function readText(rel) {
  return fs.readFileSync(path.join(ROOT, rel), "utf8");
}
function walk(dir, out) {
  const abs = path.join(ROOT, dir);
  if (!fs.existsSync(abs)) return out;
  for (const name of fs.readdirSync(abs)) {
    if (name === "node_modules" || name === ".git" || name === "data" || name === "public") continue;
    const rel = path.join(dir, name);
    const stat = fs.statSync(path.join(ROOT, rel));
    if (stat.isDirectory()) walk(rel, out);
    else if (name.endsWith(".js")) out.push(rel);
  }
  return out;
}
function isCommentLine(line) {
  const t = line.trim();
  return t.startsWith("//") || t.startsWith("*") || t.startsWith("/*");
}

async function request(method, pathname, options) {
  const opts = options || {};
  const headers = {};
  if (opts.token) headers.Authorization = "Bearer " + opts.token;
  if (opts.body) headers["Content-Type"] = "application/json";
  if (opts.accept) headers.Accept = opts.accept;
  const res = await fetch(BASE + pathname, {
    method,
    headers,
    body: opts.body ? JSON.stringify(opts.body) : undefined,
  });
  const text = await res.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch (_) {
    json = null;
  }
  return { status: res.status, text, json };
}

async function login(account) {
  const out = await request("POST", "/api/auth/login", { body: account });
  return out;
}

// ── R1: login page ────────────────────────────────────────────────────────────
async function R1() {
  console.log("R1 login page: email+password only");
  const page = await request("GET", "/", { accept: "text/html" });
  ok(page.status === 200, "GET / (Accept: text/html) answers 200");
  const html = page.text || "";
  ok(html.length > 10000, "served home page is the full index.html (" + html.length + " bytes)");
  ok(!/Invalid email\/password/.test(html), "served page has no 'Invalid email/password' text");
  ok(!/API Key \(optional/i.test(html), "served page has no 'API Key (optional ...)' field label");
  ok(!/name="api_key"/.test(html), "served page has no api_key input");
  ok(!/with your API key/i.test(html), "served page has no 'with your API key' copy");
  const emails = (html.match(/name="email"/g) || []).length;
  const passwords = (html.match(/name="password"/g) || []).length;
  ok(emails === 2, "exactly two email inputs (inline + modal), found " + emails);
  ok(passwords === 2, "exactly two password inputs (inline + modal), found " + passwords);
  ok(/\/api\/auth\/login/.test(html), "served page posts to /api/auth/login");
  const file = readText("public/index.html");
  ok(!/api_key/.test(file), "public/index.html has no api_key reference");
  ok(/var email = form\.email/.test(file) && /var password = form\.password/.test(file), "handler reads form.email and form.password");
  report("INTENT_R1_OK");
}

// ── R2: credentials ───────────────────────────────────────────────────────────
async function R2() {
  console.log("R2 credentials: admin@gmail.com / user@example.com with 105585");
  const admin = await login(ADMIN);
  ok(admin.status === 200 && admin.json && admin.json.ok === true, "admin login answers 200 ok=true");
  ok(admin.json && admin.json.user && admin.json.user.role === "admin", "admin login returns role=admin");
  ok(admin.json && admin.json.user && admin.json.user.email === ADMIN.email, "admin login returns admin@gmail.com");
  const user = await login(USER);
  ok(user.status === 200 && user.json && user.json.ok === true, "user login answers 200 ok=true");
  ok(user.json && user.json.user && user.json.user.role === "user", "user login returns role=user");
  const env = readText(".env");
  ok(/^ADMIN_PASSWORD=105585$/m.test(env), ".env ADMIN_PASSWORD=105585");
  ok(/^DEFAULT_USER_PASSWORD=105585$/m.test(env), ".env DEFAULT_USER_PASSWORD=105585");
  report("INTENT_R2_OK");
  return admin.json && admin.json.token;
}

// ── R3: every admin view is API-backed ────────────────────────────────────────
const VIEW_ENDPOINTS = {
  dashboard: ["/api/system", "/api/admin/stats"],
  activity: ["/api/admin/stats"],
  models: ["/api/admin/models"],
  chat: ["/api/admin/provider-models"],
  providers: ["/api/admin/providers"],
  users: ["/api/admin/users"],
  services: ["/api/admin/services", "/api/admin/provider-models"],
  agents: ["/api/admin/agents"],
  connectors: ["/api/admin/connectors", "/api/admin/connector-usage"],
  conversations: ["/api/admin/conversations"],
  runtime: ["/api/system"],
  memory: ["/api/memory?project=" + MEMORY_PROJECT],
  metrics: ["/api/admin/stats"],
  logs: ["/api/admin/stats"],
  sessions: ["/api/sessions"],
  console: ["/api/admin/models", "/v1/models"],
  mcp: ["/api/config/mcp"],
  // Client-side only screens: no server data is rendered, so there is no
  // endpoint to probe. They are listed explicitly instead of being skipped.
  transport: [],
  settings: [],
};
const CLIENT_ONLY = new Set(["transport", "settings"]);

async function R3(token) {
  console.log("R3 admin views: every view is backed by a live API call");
  const page = await request("GET", "/admin", { accept: "text/html" });
  ok(page.status === 200, "GET /admin (Accept: text/html) answers 200");
  const html = page.text || "";
  ok(html.length > 100000, "served admin.html is the full panel (" + html.length + " bytes)");
  const views = [];
  const re = /data-(?:ay-)?view="([a-z]+)"/g;
  let m;
  while ((m = re.exec(html)) !== null) if (!views.includes(m[1])) views.push(m[1]);
  ok(views.length >= 19, "sidebar exposes " + views.length + " views");
  for (const view of views) {
    if (!Object.prototype.hasOwnProperty.call(VIEW_ENDPOINTS, view)) {
      ok(false, "view '" + view + "' has no endpoint mapping");
      continue;
    }
    const endpoints = VIEW_ENDPOINTS[view];
    if (CLIENT_ONLY.has(view)) {
      ok(!/api\('\/api\//.test(sectionFor(html, view)), "view '" + view + "' is client-side config only (no hidden API claim)");
      console.log("  NOTE " + view + " -> CLIENT_ONLY (client-side screen, no server data)");
      continue;
    }
    ok(sectionExists(html, view), "view '" + view + "' has a loader (" + loaderHint(view) + ")");
    for (const endpoint of endpoints) {
      if (endpoint.includes("project=" + MEMORY_PROJECT)) {
        fs.mkdirSync(path.join(ROOT, "data", "projects", MEMORY_PROJECT), { recursive: true });
      }
      const out = await request("GET", endpoint, { token });
      ok(out.status === 200, "view '" + view + "' -> " + endpoint + " answers " + out.status);
      if (endpoint.startsWith("/api/memory")) {
        ok(out.json && out.json.ok === true && out.json.state, "memory endpoint returns {ok, state}");
      }
    }
  }
  ok(/api\('\/api\/memory\?project='/.test(html), "memory view calls /api/memory?project=<slug>");
  ok(!/Memory self-test is not available|Clearing the prompt cache is not available/.test(html), "memory placeholders are gone");
  ok(!/Publish descriptors/.test(html), "old descriptor placeholder is gone");
  report("INTENT_R3_OK");
}

function loaderHint(view) {
  if (view === "memory") return "loadMemory -> /api/memory";
  if (["services", "agents", "connectors", "conversations"].includes(view)) return "AY_LOADERS";
  return "go('" + view + "')";
}
function sectionFor(html, view) {
  const start = html.indexOf('id="view-' + view + '"');
  if (start === -1) return "";
  const end = html.indexOf("</section>", start);
  return end === -1 ? html.slice(start) : html.slice(start, end);
}
function sectionExists(html, view) {
  if (html.includes('id="view-' + view + '"')) return true;
  return new RegExp("(?:view ===|data-view=)[\"']" + view + "[\"']").test(html);
}

// ── R4: runtime does not depend on the admin panel ────────────────────────────
async function R4() {
  console.log("R4 runtime serves the panel, never depends on it");
  const files = ["api.js"].concat(walk("lib", []), walk("modules", []), walk("provider", []), walk("agent", []), walk("transport", []));
  const violations = [];
  const allowed = [];
  for (const rel of files) {
    const lines = readText(rel).split("\n");
    lines.forEach((line, index) => {
      if (!/admin\.html/.test(line)) return;
      if (isCommentLine(line)) return;
      if (/readFileSync\(.*public.*admin\.html/.test(line)) {
        allowed.push(rel + ":" + (index + 1));
        return;
      }
      if (/no admin\.html/.test(line)) return;
      violations.push(rel + ":" + (index + 1) + " " + line.trim().slice(0, 90));
    });
  }
  ok(violations.length === 0, "no runtime file reads admin.html as logic (violations: " + violations.length + ")");
  for (const v of violations) console.log("    " + v);
  ok(allowed.length === 1 && allowed[0].startsWith("api.js:"), "exactly one static-serve read of public/admin.html: " + (allowed[0] || "none"));
  const routing = readText("api.js");
  ok(/url\.pathname === "\/admin" \? "admin\.html"/.test(routing), "GET /admin serves the static file only");
  ok(!/require\([^)]*public\//.test(routing), "api.js never requires a file from public/");
  const panel = readText("public/admin.html");
  const apiCalls = new Set((panel.match(/api\('(\/api\/[^']*)'/g) || []).map((s) => s.slice(5, -1)));
  ok(apiCalls.size >= 15, "public/admin.html calls " + apiCalls.size + " distinct /api endpoints");
  ok(!/src="[^"]*\/api\/bundle|require\(['"]\.\.\/lib/.test(panel), "panel loads no server-side module");
  report("INTENT_R4_OK");
  return { apiCalls: apiCalls.size };
}

// ── R5: no runtime document dependency ────────────────────────────────────────
async function R5() {
  console.log("R5 runtime is schema-based, not document-based");
  const files = ["api.js"].concat(walk("lib", []), walk("modules", []), walk("provider", []), walk("agent", []), walk("transport", []));
  const violations = [];
  const comments = [];
  for (const rel of files) {
    const lines = readText(rel).split("\n");
    lines.forEach((line, index) => {
      if (!/document\/[\w./-]+\.md/.test(line) && !/path\.join\([^)]*["']document["']/.test(line)) return;
      if (isCommentLine(line)) {
        comments.push(rel + ":" + (index + 1));
        return;
      }
      violations.push(rel + ":" + (index + 1) + " " + line.trim().slice(0, 100));
    });
  }
  ok(violations.length === 0, "no runtime non-comment reference to document/*.md (violations: " + violations.length + ")");
  for (const v of violations) console.log("    " + v);
  console.log("  NOTE comment-only document references: " + (comments.join(", ") || "none"));
  const testRead = readText("tests/r2t-default-off-check.js");
  ok(/document\/FEATURE-GAP-CHECK\.md/.test(testRead), "the only doc read lives in tests/r2t-default-off-check.js");

  const db = new DatabaseSync(path.join(ROOT, "data", "models.db"));
  const tables = db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map((r) => r.name);
  for (const table of ["agents", "providers", "models", "users", "ethics_rules"]) {
    ok(tables.includes(table), "schema table '" + table + "' exists");
  }
  for (const table of ["agents", "providers", "users", "ethics_rules"]) {
    const count = db.prepare("SELECT COUNT(*) AS c FROM " + table).get().c;
    ok(Number(count) > 0, "schema table '" + table + "' holds " + count + " row(s)");
  }
  ok(/INSERT INTO agents|upsertAgent|saveAgent/.test(readText("lib/foundation/bootstrap-seed.js")), "seeded agents are persisted into the agents table");
  db.close();
  report("INTENT_R5_OK");
}

function report(marker) {
  if (failures === 0) console.log(marker);
  else {
    console.log(marker.replace("_OK", "_FAIL"));
    console.log("VERIFY_FAILED count=" + failures);
  }
}

const target = String(process.argv[2] || "ALL").toUpperCase();
(async () => {
  const run = { R1, R2, R3, R4, R5 };
  const order = target === "ALL" ? ["R1", "R2", "R3", "R4", "R5"] : [target];
  for (const name of order) {
    if (!run[name]) {
      console.log("unknown check: " + name + " (use R1..R5 or ALL)");
      process.exit(2);
    }
    try {
      if (name === "R3") {
        const token = global.__token || (await login(ADMIN)).json?.token;
        await R3(token);
      } else {
        const out = await run[name]();
        if (name === "R2") global.__token = out;
      }
    } catch (error) {
      failures += 1;
      console.log("  FAIL " + name + " threw: " + (error && error.message ? error.message : error));
      console.log("INTENT_" + name + "_FAIL");
    }
  }
  if (failures === 0 && target === "ALL") console.log("ADMIN_API_OK");
  process.exit(failures === 0 ? 0 : 1);
})();
