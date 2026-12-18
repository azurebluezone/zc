"use strict";
// ─── tests/sse-wire-check.js ──────────────────────────────────────────
// Offline proof for the raw SSE tap and the OpenAI chat-completions event
// validator. No server, no provider key: fixtures + source checks only.
//
// Prints one marker per verified requirement and SSE_WIRE_OK last.

const fs = require("fs");
const os = require("os");
const path = require("path");
const sseWire = require("../lib/sse-wire.js");

const ROOT = path.resolve(__dirname, "..");
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "sse-wire-"));
const logFile = path.join(tmpDir, "sse-raw.log");
let failed = 0;

function ok(marker, detail) {
  console.log(marker + " — " + detail);
}
function fail(name, detail) {
  failed += 1;
  console.log("FAIL " + name + " — " + detail);
}
function assert(name, condition, detail) {
  if (!condition) fail(name, detail || "assertion failed");
  return condition;
}
function readLines(file) {
  if (!fs.existsSync(file)) return [];
  return fs.readFileSync(file, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
}

// ─── R1: raw frame tap keeps the exact frame + attribution ───────────
const tap = sseWire.open({ route: "chat-completions", logFile });
tap.setMeta({ agent: "team-sync" });
tap.setProvider("groq", "qwen/qwen3.8-27b");
const validChunk = {
  id: "chatcmpl-thin-test", object: "chat.completion.chunk", created: 1,
  model: "team-sync",
  choices: [{ index: 0, delta: { role: "assistant", content: "PING" }, finish_reason: null }],
};
const invalidChunk = { choices: [{ index: 0, delta: { content: 42 }, finish_reason: null }] };
tap.emitFrame(validChunk, { event: "chunk" });
tap.emitFrame(invalidChunk, { event: "chunk" });
tap.emitRaw("[DONE]", { event: "done" });
tap.close();
const tapLines = readLines(logFile);
const invalidLine = tapLines.find((l) => l.level === "SSE_INVALID_FRAME");
if (assert("tap-write", tapLines.length >= 1, "nothing written to " + logFile)) {
  if (assert("tap-invalid", !!invalidLine, "invalid frame was not logged")) {
    if (assert("tap-raw", invalidLine.raw === JSON.stringify(invalidChunk), "raw mismatch: " + invalidLine.raw)) {
      if (assert("tap-attribution",
        invalidLine.provider === "groq" && invalidLine.model === "qwen/qwen3.8-27b" &&
        invalidLine.agent === "team-sync" && invalidLine.chunk > 0,
        "provider/model/agent/chunk missing: " + JSON.stringify(invalidLine))) {
        ok("SSE_TAP_OK", "invalid frame logged with raw, provider, model, agent, chunk=" + invalidLine.chunk);
      }
    }
  }
}

// ─── R2: schema rejects null/unexpected types with a JSON path ───────
const validCases = [
  ["done", "[DONE]"],
  ["role chunk", validChunk],
  ["terminal", { choices: [{ index: 0, delta: {}, finish_reason: "stop" }] }],
  ["usage chunk", { choices: [], usage: { prompt_tokens: 1, completion_tokens: 2, total_tokens: 3 } }],
  ["error object", { error: { message: "boom", type: "server_error", code: "server_error" } }],
  ["verification event", { passed: true, score: 1, checks: [] }],
];
const invalidCases = [
  ["error as string", { error: "provider-failed" }, "error"],
  ["tool arguments object", { choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: {} } }] } }] }, "choices[0].delta.tool_calls[0].function.arguments"],
  ["usage token string", { choices: [], usage: { prompt_tokens: "3" } }, "usage.prompt_tokens"],
  ["delta content number", { choices: [{ delta: { content: 7 } }] }, "choices[0].delta.content"],
  ["choices object", { choices: {} }, "choices"],
  ["error code object", { error: { message: "x", code: {} } }, "error.code"],
  ["error without message", { error: { code: "x" } }, "error.message"],
];
let schemaBad = 0;
validCases.forEach(([name, value]) => {
  const r = sseWire.validateChatEvent(value);
  if (!r.ok) { schemaBad += 1; fail("schema-valid " + name, JSON.stringify(r.violations)); }
});
invalidCases.forEach(([name, value, expectedPath]) => {
  const r = sseWire.validateChatEvent(value);
  const hit = r.violations.some((v) => v.path === expectedPath);
  if (r.ok || !hit) {
    schemaBad += 1;
    fail("schema-invalid " + name, "expected " + expectedPath + " got " + JSON.stringify(r.violations));
  }
});
if (schemaBad === 0) {
  ok("SSE_SCHEMA_OK", validCases.length + " valid accepted, " + invalidCases.length + " malformed rejected with exact path");
}

// ─── R3: upstream parse failure keeps the exact raw line ─────────────
const upstreamFile = path.join(tmpDir, "upstream.log");
sseWire.upstreamParseFail({
  provider: "groq",
  model: "qwen/qwen3.8-27b",
  raw: "data: {\"choices\":[{\"delta\":",
  error: "Unexpected end of JSON input",
  logFile: upstreamFile,
});
const upLines = readLines(upstreamFile);
const up = upLines[0];
const openaiSrc = fs.readFileSync(path.join(ROOT, "provider", "openai.js"), "utf8");
const staticParse = openaiSrc.includes("sseWire.upstreamParseFail") &&
  openaiSrc.includes("provider: cfg.id") &&
  openaiSrc.includes("model: params.model") &&
  openaiSrc.includes("raw: line");
if (assert("upstream-log", !!up, "no upstream parse-fail line")) {
  if (assert("upstream-fields",
    up.level === "SSE_UPSTREAM_PARSE_FAIL" && up.provider === "groq" &&
    up.model === "qwen/qwen3.8-27b" && up.raw === "data: {\"choices\":[{\"delta\":" &&
    typeof up.error === "string",
    JSON.stringify(up))) {
    if (assert("upstream-static", staticParse, "provider/openai.js is missing the parse-fail tap")) {
      ok("SSE_UPSTREAM_RAW_OK", "raw line + provider + model logged instead of silent drop");
    }
  }
}

// ─── R4: provider/model/chunk attribution on a rejected frame ────────
const routeFile = path.join(tmpDir, "route.log");
const routeTap = sseWire.open({ route: "chat-completions", logFile: routeFile });
routeTap.setProvider("custom_1", "deepseek/deepseek-v4.1-flash-1017-free");
routeTap.setMeta({ agent: "bug-hunter" });
routeTap.emitFrame({ choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: [] } }] } }] }, { event: "chunk" });
routeTap.close();
const routeLines = readLines(routeFile);
const routeBad = routeLines.find((l) => l.level === "SSE_INVALID_FRAME");
if (assert("routing-log", !!routeBad, "no invalid-frame line")) {
  if (assert("routing-attribution",
    routeBad.provider === "custom_1" &&
    routeBad.model === "deepseek/deepseek-v4.1-flash-1017-free" &&
    routeBad.agent === "bug-hunter" &&
    routeBad.violations.some((v) => v.path === "choices[0].delta.tool_calls[0].function.arguments"),
    JSON.stringify(routeBad))) {
    ok("SSE_ROUTING_OK", "provider/model/chunk attribution printed on the violating frame");
  }
}

// ─── R5: the proven invalid error frame is fixed ─────────────────────
const apiSrc = fs.readFileSync(path.join(ROOT, "api.js"), "utf8");
const stringErrorGone = !apiSrc.includes("JSON.stringify({ error: SAFE_REASONS");
const errorUsesObject = apiSrc.includes('openaiErrorBody("server_error", SAFE_REASONS.has(msg) ? msg : "provider-failed", "server_error", null)');
if (assert("error-shape-string", stringErrorGone, "api.js still writes an error string over SSE")) {
  if (assert("error-shape-object", errorUsesObject, "input stream error does not use openaiErrorBody")) {
    const probe = sseWire.validateChatEvent({ error: { message: "provider-failed", type: "server_error", param: null, code: "server_error" } });
    if (assert("error-shape-schema", probe.ok, JSON.stringify(probe.violations))) {
      ok("SSE_ERROR_SHAPE_OK", "error frame is an object with message + code, schema-valid");
    }
  }
}

// ─── R6: both stream paths wired ────────────────────────────────────
const tapCount = (apiSrc.match(/sseWire\.open\(/g) || []).length;
const chatWired = apiSrc.includes('sseWire.open({ route: "chat-completions" })');
const webWired = apiSrc.includes('sseWire.open({ route: "web-input" })');
const emits = (apiSrc.match(/\.emitFrame\(/g) || []).length;
if (assert("wiring-count", tapCount >= 2, "sseWire.open count=" + tapCount)) {
  if (assert("wiring-paths", chatWired && webWired, "chat-completions/web-input tap missing")) {
    if (assert("wiring-emits", emits >= 5, "emitFrame count=" + emits)) {
      ok("SSE_WIRING_OK", tapCount + " stream paths wired, " + emits + " frame emissions validated");
    }
  }
}

// ─── cleanup + verdict ──────────────────────────────────────────────
try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch (_) {}
if (failed > 0) {
  console.log("SSE_WIRE_FAILED — " + failed + " check(s) failed");
  process.exit(1);
}
console.log("SSE_WIRE_OK");
