// Tests for Phase AS (OpenAI-compatible completion surface + routes).
// Boots the real server on PORT 5061 with a fresh temp DATA_DIR and a
// canned provider, then proves each surface item — and that legitimate
// use still works:
//   a. JSON chat reply carries usage (provider-reported when present,
//      honest fallback otherwise) + created + id + object + model.
//   b. temperature / top_p / max_tokens reach the provider; out of
//      range is a 400, never a silent clamp.
//   c. The client's model field resolves the alias; unknown alias and
//      a real name passed as model are both 404 model_not_found.
//   d. Errors on the completion surface are OpenAI-shaped
//      {error:{message,type,param,code}}.
//   e. A tool call returns OpenAI tool_calls AND the tool executes
//      (get_time) with the final answer reflecting the tool result;
//      streaming surfaces tool_calls in the terminal chunk, never as
//      raw text tokens.
//   f. image_url parts: Phase AY honest placeholder without a mapping;
//      with supports_media=1 the part reaches the canned provider.
//   g. /v1/audio/*: Phase AY no-mapping chat-completion fallback.
//   h. /v1/completions (JSON + SSE) and /v1/embeddings are real
//      against the canned provider.
//   i. Client system messages are dropped (the gateway builds its own
//      system prompt); client tool-role messages are dropped too.
//   Routes: POST /mcp (initialize / tools/list / tools/call / unknown
//   method / bad JSON / GET 405) and POST /api/chat/upload (round-trip
//   + chat with attachments + unknown id 400 + non-multipart 415).
//   tool_choice: "none" sends no tools; a named builtin runs only
//   that tool; an unknown name is a 400; a disabled named tool is a 400.
//
// Run: node tests/test-phase-as.js
"use strict";

const fs = require("fs");
const http = require("http");
const os = require("os");
const path = require("path");

const TEST_PORT = 5071;
const CANNED_PORT = 5185;
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "zc-phase-as-root-"));
const DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "zc-phase-as-data-"));
const DB_PATH = path.join(DATA_DIR, "models.db");
const REAL_MODEL = "minimaxai/minimax-m3.1-flash";
const REAL_NAMES = [
  "nvidia/nemotron-3-nano-omni-30b-a3b-reasoning",
  "nvidia/nemotron-3.5-bolt-e4b",
  REAL_MODEL,
  "google/gemma-4-31b-it",
  "stepfun-ai/step-5-preview",
  "nvidia/nemotron-3.5-lightning-30b-a3b",
];
// team-heart's persona: modelId "team-sync", modelReal REAL_MODEL.
const ALIAS = "team-sync";

let passed = 0;
let failed = 0;
function check(name, cond, detail) {
  if (cond) {
    passed += 1;
  } else {
    failed += 1;
    console.error("FAIL: " + name + (detail === undefined ? "" : " — " + detail));
  }
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

process.env.PORT = String(TEST_PORT);
process.env.BIND_HOST = "127.0.0.1";
process.env.APP_ROOT = TMP;
process.env.DATA_DIR = DATA_DIR;
process.env.DB_SQLITE_PATH = DB_PATH;
process.env.CUSTOM_PROVIDER_1_URL = "http://127.0.0.1:" + CANNED_PORT + "/v1";
process.env.CUSTOM_PROVIDER_1_MODELS = REAL_NAMES.join(",");
process.env.GROQ_BASE = "http://127.0.0.1:9/v1";
process.env.GEMINI_BASE = "http://127.0.0.1:9";
process.env.OLLAMA_BASE = "http://127.0.0.1:9";
process.env.OLLAMA_CLOUD_BASE = "http://127.0.0.1:9";

const { main, state } = require("../api");
const { syncServiceMappings } = require("../lib/service-mapping");

function textOf(m) {
  if (typeof m.content === "string") return m.content;
  if (Array.isArray(m.content)) {
    return m.content.map((p) => (p && p.type === "text" ? p.text || "" : "")).join("\n");
  }
  return "";
}

async function req(method, route, opts) {
  const o = opts || {};
  const headers = { connection: "close" };
  if (o.key) headers["x-api-key"] = o.key;
  if (o.headers) Object.assign(headers, o.headers);
  let body = undefined;
  if (o.body !== undefined) {
    if (Buffer.isBuffer(o.body)) {
      body = o.body;
    } else {
      body = JSON.stringify(o.body);
      headers["content-type"] = "application/json";
    }
    headers["content-length"] = String(Buffer.byteLength(body));
  }
  const res = await fetch("http://127.0.0.1:" + TEST_PORT + route, { method, headers, body });
  const text = await res.text();
  return { status: res.status, text, headers: res.headers };
}

function parse(text) {
  try {
    return JSON.parse(text);
  } catch (_) {
    return {};
  }
}

// Every provider request the canned server sees, in order (full body).
const seenRequests = [];
const seenEmbeddings = [];

const canned = http.createServer((req, res) => {
  let raw = "";
  req.on("data", (c) => {
    raw += c;
  });
  req.on("end", () => {
    let body = {};
    try {
      body = JSON.parse(raw || "{}");
    } catch (_) {
      body = {};
    }
    const send = (status, payload) => {
      const text = JSON.stringify(payload);
      res.writeHead(status, {
        "content-type": "application/json",
        "content-length": Buffer.byteLength(text),
      });
      res.end(text);
    };
    if (req.method === "GET" && req.url === "/v1/models") {
      return send(200, { object: "list", data: [{ id: REAL_MODEL, object: "model" }] });
    }
    if (req.method === "POST" && req.url === "/v1/embeddings") {
      seenEmbeddings.push(body);
      return send(200, {
        object: "list",
        data: [{ object: "embedding", index: 0, embedding: [0.1, 0.2, 0.3] }],
        model: body.model,
        usage: { prompt_tokens: 5, total_tokens: 5 },
      });
    }
    if (req.method === "POST" && req.url === "/v1/chat/completions") {
      const messages = Array.isArray(body.messages) ? body.messages : [];
      seenRequests.push({
        model: body.model || "",
        temperature: body.temperature,
        top_p: body.top_p,
        max_tokens: body.max_tokens,
        tools: Array.isArray(body.tools) ? body.tools.length : 0,
        messages,
      });
      const allText = messages.map((m) => textOf(m)).join("\n");
      const toolMsg = messages.find((m) => m.role === "tool");
      let content;
      let toolCalls = null;
      if (toolMsg) {
        // Round 2 of the tool loop: the tool result is in context, so
        // the final answer reflects what the tool actually returned.
        content = "FINAL-WITH-TOOL: " + textOf(toolMsg);
      } else if (allText.indexOf("TRIGGER-TOOL what time is it") !== -1 && Array.isArray(body.tools) && body.tools.length > 0) {
        // A provider only calls a tool it was offered.
        toolCalls = [{
          id: "call_canned_1",
          type: "function",
          function: { name: "dispatch_tool", arguments: JSON.stringify({ tool: "get_time", args: {} }) },
        }];
        content = "";
      } else {
        content = "ECHO: " + JSON.stringify(messages.map((m) => m.role + ":" + textOf(m).slice(0, 500)));
      }
      const noUsage = allText.indexOf("NO-USAGE") !== -1;
      if (body.stream === true) {
        res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
        const frame = (delta, finish, usage) => "data: " + JSON.stringify({
          id: "chatcmpl-canned", object: "chat.completion.chunk", created: 0, model: REAL_MODEL,
          choices: [{ index: 0, delta, finish_reason: finish }],
          ...(usage ? { usage } : {}),
        }) + "\n\n";
        if (toolCalls) {
          // The model calls the dispatcher tool: one delta frame
          // carrying the call, then the terminal frame. A stream that
          // never sends tool_calls can never prove the tool loop.
          res.write(frame({ tool_calls: toolCalls.map((t, i) => ({ index: i, id: t.id, type: "function", function: t.function })) }, null));
          res.write(frame({}, "tool_calls", noUsage ? undefined : { prompt_tokens: 3, completion_tokens: 4, total_tokens: 7 }));
        } else {
          const half = Math.floor(content.length / 2);
          res.write(frame({ content: content.slice(0, half) }, null));
          res.write(frame({ content: content.slice(half) }, null));
          // The terminal frame carries the usage (OpenAI
          // stream_options.include_usage pattern).
          res.write(frame({}, "stop", noUsage ? undefined : { prompt_tokens: 3, completion_tokens: 4, total_tokens: 7 }));
        }
        res.write("data: [DONE]\n\n");
        res.end();
        return;
      }
      const payload = {
        id: "chatcmpl-canned",
        object: "chat.completion",
        created: 0,
        model: REAL_MODEL,
        choices: [{ index: 0, message: { role: "assistant", content, tool_calls: toolCalls }, finish_reason: toolCalls ? "tool_calls" : "stop" }],
      };
      if (!noUsage) payload.usage = { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 };
      return send(200, payload);
    }
    return send(404, { error: { message: "not found" } });
  });
});

async function waitHealth(port, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await req("GET", "/health", {});
      if (res.status === 200 && parse(res.text).ok) return true;
    } catch (_) {
      /* not up yet */
    }
    await sleep(250);
  }
  return false;
}

function sseFrames(raw) {
  return raw.split("\n\n").map((b) => b.replace(/^data: /, "")).filter(Boolean);
}

function multipartBody(boundary, filename, content, mime) {
  const head = Buffer.from(
    "--" + boundary + "\r\n" +
    "Content-Disposition: form-data; name=\"file\"; filename=\"" + filename + "\"\r\n" +
    "Content-Type: " + mime + "\r\n\r\n",
    "utf8",
  );
  const tail = Buffer.from("\r\n--" + boundary + "--\r\n", "utf8");
  return Buffer.concat([head, Buffer.from(content, "utf8"), tail]);
}

async function mainTest() {
  await new Promise((resolve) => canned.listen(CANNED_PORT, "127.0.0.1", resolve));
  const server = await main();
  check("gateway boots", await waitHealth(TEST_PORT, 30000));

  const admin = state.auth.createUser({ name: "phaseas-admin", role: "admin" });
  const user = state.auth.createUser({ name: "phaseas-user", role: "user" });
  check("test users created", admin.ok && user.ok);
  const adminKey = admin.apiKey;
  const userKey = user.apiKey;

  // ── a. JSON chat reply: usage + created + id + object + model ──────
  const chat = await req("POST", "/v1/chat/completions", { key: userKey, body: { messages: [{ role: "user", content: "Say hello" }] } });
  const chatBody = parse(chat.text);
  check("a: chat answers 200", chat.status === 200, "status=" + chat.status + " " + chat.text.slice(0, 200));
  check("a: id + object are OpenAI-shaped", typeof chatBody.id === "string" && chatBody.object === "chat.completion");
  check("a: created is unix seconds", typeof chatBody.created === "number" && chatBody.created > 1700000000 && chatBody.created < 2000000000, "created=" + chatBody.created);
  check("a: model is the routed agent alias", chatBody.model === ALIAS, "model=" + chatBody.model);
  check(
    "a: usage is the provider-reported counts",
    chatBody.usage && chatBody.usage.prompt_tokens === 1 && chatBody.usage.completion_tokens === 1 && chatBody.usage.total_tokens === 2,
    JSON.stringify(chatBody.usage),
  );
  check("a: choices carry the answer", chatBody.choices && chatBody.choices[0] && typeof chatBody.choices[0].message.content === "string");

  // ── a (fallback): a provider that reports no usage ─────────────────
  const noUsage = await req("POST", "/v1/chat/completions", { key: userKey, body: { messages: [{ role: "user", content: "Say hello NO-USAGE" }] } });
  const noUsageBody = parse(noUsage.text);
  check(
    "a: fallback usage is present and honest (prompt + completion = total)",
    noUsage.status === 200 && noUsageBody.usage &&
      typeof noUsageBody.usage.prompt_tokens === "number" && noUsageBody.usage.prompt_tokens > 0 &&
      noUsageBody.usage.total_tokens === noUsageBody.usage.prompt_tokens + noUsageBody.usage.completion_tokens,
    JSON.stringify(noUsageBody.usage),
  );

  // ── b. sampling reaches the provider; out of range is a 400 ────────
  const markS = seenRequests.length;
  const samp = await req("POST", "/v1/chat/completions", { key: userKey, body: { messages: [{ role: "user", content: "Say hello" }], temperature: 0.7, top_p: 0.9, max_tokens: 100 } });
  check("b: sampling chat answers 200", samp.status === 200);
  const sampReq = seenRequests[seenRequests.length - 1];
  check("b: temperature reaches the provider", sampReq && sampReq.temperature === 0.7, "temperature=" + (sampReq && sampReq.temperature));
  check("b: top_p reaches the provider", sampReq && sampReq.top_p === 0.9, "top_p=" + (sampReq && sampReq.top_p));
  check("b: max_tokens reaches the provider", sampReq && sampReq.max_tokens === 100, "max_tokens=" + (sampReq && sampReq.max_tokens));
  void markS;
  const badTemp = await req("POST", "/v1/chat/completions", { key: userKey, body: { messages: [{ role: "user", content: "Say hello" }], temperature: 5 } });
  const badTempBody = parse(badTemp.text);
  check("b: temperature 5 is a 400, not a silent clamp", badTemp.status === 400 && badTempBody.error && badTempBody.error.param === "temperature", "status=" + badTemp.status);
  const badTopP = await req("POST", "/v1/chat/completions", { key: userKey, body: { messages: [{ role: "user", content: "Say hello" }], top_p: 0 } });
  check("b: top_p 0 is a 400", badTopP.status === 400 && parse(badTopP.text).error && parse(badTopP.text).error.param === "top_p");
  const badMax = await req("POST", "/v1/chat/completions", { key: userKey, body: { messages: [{ role: "user", content: "Say hello" }], max_tokens: 0 } });
  check("b: max_tokens 0 is a 400", badMax.status === 400 && parse(badMax.text).error && parse(badMax.text).error.param === "max_tokens");

  // ── c. the client's model field ─────────────────────────────────────
  const modelOk = await req("POST", "/v1/chat/completions", { key: userKey, body: { messages: [{ role: "user", content: "Say hello" }], model: ALIAS } });
  const modelOkBody = parse(modelOk.text);
  check("c: a known alias answers 200 with that alias as model", modelOk.status === 200 && modelOkBody.model === ALIAS, "status=" + modelOk.status + " model=" + modelOkBody.model);
  const modelBad = await req("POST", "/v1/chat/completions", { key: userKey, body: { messages: [{ role: "user", content: "Say hello" }], model: "no-such-model" } });
  const modelBadBody = parse(modelBad.text);
  check(
    "c: an unknown alias is an OpenAI-shaped 404 model_not_found",
    modelBad.status === 404 && modelBadBody.error && modelBadBody.error.code === "model_not_found" && modelBadBody.error.param === "model",
    "status=" + modelBad.status + " " + modelBad.text.slice(0, 160),
  );
  const modelReal = await req("POST", "/v1/chat/completions", { key: userKey, body: { messages: [{ role: "user", content: "Say hello" }], model: REAL_MODEL } });
  check(
    "c: a real name passed as model is a 404 (aliases only, fail-closed)",
    modelReal.status === 404 && parse(modelReal.text).error && parse(modelReal.text).error.code === "model_not_found",
    "status=" + modelReal.status,
  );

  // ── d. OpenAI error shape ───────────────────────────────────────────
  const noMsg = await req("POST", "/v1/chat/completions", { key: userKey, body: { messages: [] } });
  const noMsgBody = parse(noMsg.text);
  check(
    "d: a bad request is OpenAI-shaped {error:{message,type,param,code}}",
    noMsg.status === 400 && noMsgBody.error && typeof noMsgBody.error.message === "string" &&
      noMsgBody.error.type === "invalid_request_error" && typeof noMsgBody.error.code === "string",
    noMsg.text.slice(0, 160),
  );

  // ── e. tool calling: OpenAI tool_calls AND the tool executes ───────
  const markT = seenRequests.length;
  const tool = await req("POST", "/v1/chat/completions", { key: userKey, body: { messages: [{ role: "user", content: "TRIGGER-TOOL what time is it" }] } });
  const toolBody = parse(tool.text);
  check("e: tool chat answers 200", tool.status === 200, "status=" + tool.status + " " + tool.text.slice(0, 200));
  const msg = toolBody.choices && toolBody.choices[0] && toolBody.choices[0].message;
  check(
    "e: the message carries OpenAI tool_calls naming the tool that ran",
    !!msg && Array.isArray(msg.tool_calls) && msg.tool_calls.length === 1 &&
      msg.tool_calls[0].type === "function" && msg.tool_calls[0].function.name === "get_time" &&
      typeof msg.tool_calls[0].function.arguments === "string",
    JSON.stringify(msg && msg.tool_calls),
  );
  check(
    "e: the final answer reflects the tool result (the tool ran)",
    !!msg && typeof msg.content === "string" && msg.content.indexOf("FINAL-WITH-TOOL:") === 0,
    (msg && msg.content || "").slice(0, 120),
  );
  check(
    "e: the provider was called twice (tool call, then the final round)",
    seenRequests.length - markT === 2,
    "calls=" + (seenRequests.length - markT),
  );

  // ── e (streaming): tool_calls in the terminal chunk, usage before [DONE]
  const streamTool = await req("POST", "/v1/chat/completions", { key: userKey, body: { messages: [{ role: "user", content: "TRIGGER-TOOL what time is it" }], stream: true } });
  check("e: streaming tool chat answers 200", streamTool.status === 200);
  const toolFrames = sseFrames(streamTool.text).map((f) => { try { return JSON.parse(f); } catch (_) { return null; } }).filter(Boolean);
  const toolCallFrame = toolFrames.find((f) => f.choices && f.choices[0] && f.choices[0].delta && Array.isArray(f.choices[0].delta.tool_calls));
  check(
    "e: streaming ends [DONE]",
    streamTool.text.indexOf("data: [DONE]") !== -1,
  );
  check(
    "e: a streaming chunk carries delta.tool_calls (never raw text)",
    !!toolCallFrame && toolCallFrame.choices[0].delta.tool_calls[0].function.name === "get_time",
    JSON.stringify(toolCallFrame && toolCallFrame.choices),
  );
  check(
    "e: no streamed content token pretends to be a tool call",
    toolFrames.every((f) => !(f.choices && f.choices[0] && f.choices[0].delta && typeof f.choices[0].delta.content === "string" && f.choices[0].delta.content.indexOf("dispatch_tool") !== -1)),
  );

  // ── streaming: SSE chunks ending [DONE] with usage ─────────────────
  const stream = await req("POST", "/v1/chat/completions", { key: userKey, body: { messages: [{ role: "user", content: "Say hello" }], stream: true } });
  check("stream: SSE answers 200", stream.status === 200);
  check("stream: ends with [DONE]", stream.text.indexOf("data: [DONE]") !== -1);
  const frames = sseFrames(stream.text).map((f) => { try { return JSON.parse(f); } catch (_) { return null; } }).filter(Boolean);
  const usageFrame = frames.find((f) => f.usage && Array.isArray(f.choices) && f.choices.length === 0);
  check(
    "stream: a final usage chunk precedes [DONE] (provider counts)",
    !!usageFrame && usageFrame.usage.prompt_tokens === 3 && usageFrame.usage.completion_tokens === 4 && usageFrame.usage.total_tokens === 7,
    JSON.stringify(usageFrame && usageFrame.usage),
  );

  // ── f. media: Phase AY honest placeholder without a mapping,
    // pass-through with it (was 400 media_not_supported before AY) ──
  const imgMsg = [{ role: "user", content: [{ type: "text", text: "What is in this image?" }, { type: "image_url", image_url: { url: "data:image/png;base64,iVBORw0KGgo=" } }] }];
  const markM0 = seenRequests.length;
  const imgNo = await req("POST", "/v1/chat/completions", { key: userKey, body: { messages: imgMsg } });
  const imgNoBody = parse(imgNo.text);
  check(
    "f: image input without a mapping completes 200 (Phase AY fallback)",
    imgNo.status === 200 && imgNoBody.choices && imgNoBody.choices[0].message.content.length > 0,
    "status=" + imgNo.status + " " + imgNo.text.slice(0, 160),
  );
  check("f: provider got the honest placeholder, never the image part",
    seenRequests.length > markM0 &&
    JSON.stringify(seenRequests[seenRequests.length - 1].messages).includes("no image model is mapped") &&
    !JSON.stringify(seenRequests[seenRequests.length - 1].messages).includes("image_url"));
  state.db.prepare("UPDATE models SET supports_media = 1 WHERE name = ? AND provider = ?").run(REAL_MODEL, "custom_1");
  // Phase AT: the flag is evidence — the sync feeds the "image"
  // service mapping, and the gate reads the mapping, not the flag.
  syncServiceMappings(state.db);
  const imgYes = await req("POST", "/v1/chat/completions", { key: userKey, body: { messages: imgMsg } });
  check("f: image input with supports_media=1 answers 200", imgYes.status === 200, "status=" + imgYes.status + " " + imgYes.text.slice(0, 160));
  const imgReq = seenRequests[seenRequests.length - 1];
  check(
    "f: the image_url part reaches the provider (not stripped)",
    !!imgReq && imgReq.messages.some((m) => Array.isArray(m.content) && m.content.some((p) => p.type === "image_url")),
    JSON.stringify(imgReq && imgReq.messages),
  );
  // Back to NULL: the mapping is gone, the honest placeholder returns.
  state.db.prepare("UPDATE models SET supports_media = NULL WHERE name = ? AND provider = ?").run(REAL_MODEL, "custom_1");
  // Phase AT: the sync removes the seed row whose evidence is gone.
  syncServiceMappings(state.db);
  const imgAgain = await req("POST", "/v1/chat/completions", { key: userKey, body: { messages: imgMsg } });
  check("f: with the flag cleared, the same image completes via placeholder again",
    imgAgain.status === 200 &&
    JSON.stringify(seenRequests[seenRequests.length - 1].messages).includes("no image model is mapped"));

  // ── g. audio routes: Phase AY no-mapping chat fallback ──────────────
  const trans = await req("POST", "/v1/audio/transcriptions", { key: userKey, body: { model: ALIAS } });
  const transBody = parse(trans.text);
  check(
    "g: transcriptions with no mapping is the honest chat fallback",
    trans.status === 200 && transBody.mapped === false && transBody.fallback === "chat-completion" &&
      transBody.service === "audio" && typeof transBody.answer === "string",
    "status=" + trans.status + " " + trans.text.slice(0, 160),
  );
  const speech = await req("POST", "/v1/audio/speech", { key: userKey, body: { model: ALIAS, input: "hello" } });
  check("g: speech with no mapping is the honest chat fallback",
    speech.status === 200 && parse(speech.text).mapped === false && parse(speech.text).service === "audio");

  // ── h. /v1/completions (JSON + SSE) and /v1/embeddings ─────────────
  const comp = await req("POST", "/v1/completions", { key: userKey, body: { prompt: "Say hello" } });
  const compBody = parse(comp.text);
  check(
    "h: completions answers 200 as text_completion with usage",
    comp.status === 200 && compBody.object === "text_completion" &&
      compBody.choices && typeof compBody.choices[0].text === "string" && compBody.choices[0].text.length > 0 &&
      compBody.usage && typeof compBody.usage.total_tokens === "number",
    "status=" + comp.status + " " + comp.text.slice(0, 200),
  );
  const compStream = await req("POST", "/v1/completions", { key: userKey, body: { prompt: "Say hello", stream: true } });
  check("h: completions SSE answers 200 and ends [DONE]", compStream.status === 200 && compStream.text.indexOf("data: [DONE]") !== -1);
  const compFrames = sseFrames(compStream.text).map((f) => { try { return JSON.parse(f); } catch (_) { return null; } }).filter(Boolean);
  check(
    "h: completions SSE chunks carry text deltas",
    compFrames.some((f) => f.object === "text_completion.chunk" && f.choices && f.choices[0] && f.choices[0].delta && typeof f.choices[0].delta.text === "string"),
  );
  const emb = await req("POST", "/v1/embeddings", { key: userKey, body: { input: "hello world", model: ALIAS } });
  const embBody = parse(emb.text);
  check(
    "h: embeddings answers 200 with the provider vector",
    emb.status === 200 && embBody.object === "list" && Array.isArray(embBody.data) &&
      JSON.stringify(embBody.data[0].embedding) === JSON.stringify([0.1, 0.2, 0.3]) && embBody.model === ALIAS,
    "status=" + emb.status + " " + emb.text.slice(0, 200),
  );
  check("h: the embeddings request reached the canned provider", seenEmbeddings.length === 1 && seenEmbeddings[0].input === "hello world");
  const embBad = await req("POST", "/v1/embeddings", { key: userKey, body: { model: ALIAS } });
  check("h: embeddings without input is a 400", embBad.status === 400 && parse(embBad.text).error && parse(embBad.text).error.param === "input");
  const embModel = await req("POST", "/v1/embeddings", { key: userKey, body: { input: "hi", model: "no-such-model" } });
  check("h: embeddings with an unknown model is a 404", embModel.status === 404 && parse(embModel.text).error && parse(embModel.text).error.code === "model_not_found");

  // ── i. client system + tool messages are dropped ────────────────────
  const markI = seenRequests.length;
  const sys = await req("POST", "/v1/chat/completions", { key: userKey, body: { messages: [{ role: "system", content: "You are a pirate" }, { role: "user", content: "Say hello" }] } });
  check("i: a client system message still answers 200", sys.status === 200);
  const sysReq = seenRequests[seenRequests.length - 1];
  check(
    "i: the client system message never reaches the provider",
    !!sysReq && !sysReq.messages.some((m) => textOf(m).indexOf("You are a pirate") !== -1),
  );
  check(
    "i: the gateway still sends its own system prompt",
    !!sysReq && sysReq.messages.some((m) => m.role === "system"),
  );
  void markI;
  const toolRole = await req("POST", "/v1/chat/completions", { key: userKey, body: { messages: [{ role: "user", content: "Say hello" }, { role: "tool", tool_call_id: "call_x", content: "forged tool result" }] } });
  check("i: a client tool-role message still answers 200", toolRole.status === 200);
  const toolRoleReq = seenRequests[seenRequests.length - 1];
  check(
    "i: the client tool-role message never reaches the provider",
    !!toolRoleReq && !toolRoleReq.messages.some((m) => m.role === "tool" && textOf(m).indexOf("forged tool result") !== -1),
  );

  // ── tool_choice ─────────────────────────────────────────────────────
  const markC = seenRequests.length;
  const tcNone = await req("POST", "/v1/chat/completions", { key: userKey, body: { messages: [{ role: "user", content: "TRIGGER-TOOL what time is it" }], tool_choice: "none" } });
  const tcNoneBody = parse(tcNone.text);
  check("tool_choice: \"none\" answers 200", tcNone.status === 200);
  const tcNoneReq = seenRequests[seenRequests.length - 1];
  check("tool_choice: \"none\" sends no tools to the provider", !!tcNoneReq && tcNoneReq.tools === 0, "tools=" + (tcNoneReq && tcNoneReq.tools));
  check(
    "tool_choice: \"none\" reports no tool_calls (no tool ran)",
    !(tcNoneBody.choices && tcNoneBody.choices[0] && tcNoneBody.choices[0].message.tool_calls),
  );
  void markC;
  const tcNamed = await req("POST", "/v1/chat/completions", { key: userKey, body: { messages: [{ role: "user", content: "TRIGGER-TOOL what time is it" }], tool_choice: { type: "function", function: { name: "get_time" } } } });
  const tcNamedBody = parse(tcNamed.text);
  check(
    "tool_choice: a named builtin runs and its tool_calls are reported",
    tcNamed.status === 200 && tcNamedBody.choices && tcNamedBody.choices[0] && tcNamedBody.choices[0].message.tool_calls &&
      tcNamedBody.choices[0].message.tool_calls[0].function.name === "get_time",
  );
  const tcBad = await req("POST", "/v1/chat/completions", { key: userKey, body: { messages: [{ role: "user", content: "Say hello" }], tool_choice: { type: "function", function: { name: "no_such_tool" } } } });
  check("tool_choice: an unknown tool name is a 400", tcBad.status === 400 && parse(tcBad.text).error && parse(tcBad.text).error.param === "tool_choice");
  state.usage.setToolEnabled("get_time", false);
  const tcDisabled = await req("POST", "/v1/chat/completions", { key: userKey, body: { messages: [{ role: "user", content: "Say hello" }], tool_choice: { type: "function", function: { name: "get_time" } } } });
  check("tool_choice: a disabled named tool is a 400", tcDisabled.status === 400 && parse(tcDisabled.text).error && parse(tcDisabled.text).error.code === "tool-disabled");
  state.usage.setToolEnabled("get_time", true);

  // ── POST /mcp ───────────────────────────────────────────────────────
  const init = await req("POST", "/mcp", { key: userKey, body: { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "phase-as-test", version: "1" } } } });
  const initBody = parse(init.text);
  check(
    "mcp: initialize answers 200 with the negotiated version + server info",
    init.status === 200 && initBody.result && initBody.result.protocolVersion === "2025-06-18" &&
      initBody.result.serverInfo && initBody.result.serverInfo.name === "mission-barisal",
    "status=" + init.status + " " + init.text.slice(0, 200),
  );
  const sessionId = init.headers.get("mcp-session-id");
  check("mcp: initialize returns a session id header", typeof sessionId === "string" && sessionId.length > 0, "session=" + sessionId);
  const list = await req("POST", "/mcp", { key: userKey, headers: { "mcp-session-id": sessionId }, body: { jsonrpc: "2.0", id: 2, method: "tools/list", params: {} } });
  const listBody = parse(list.text);
  check(
    "mcp: tools/list names get_time",
    list.status === 200 && listBody.result && Array.isArray(listBody.result.tools) &&
      listBody.result.tools.some((t) => t.name === "get_time"),
  );
  const call = await req("POST", "/mcp", { key: userKey, headers: { "mcp-session-id": sessionId }, body: { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "get_time", arguments: {} } } });
  const callBody = parse(call.text);
  check(
    "mcp: tools/call get_time returns content (the tool ran)",
    call.status === 200 && callBody.result && Array.isArray(callBody.result.content) && callBody.result.content.length > 0 &&
      typeof callBody.result.content[0].text === "string" && callBody.result.content[0].text.length > 0,
    call.text.slice(0, 200),
  );
  const unknown = await req("POST", "/mcp", { key: userKey, headers: { "mcp-session-id": sessionId }, body: { jsonrpc: "2.0", id: 4, method: "no/such", params: {} } });
  check("mcp: an unknown method is -32601", parse(unknown.text).error && parse(unknown.text).error.code === -32601);
  const noSession = await req("POST", "/mcp", { key: userKey, body: { jsonrpc: "2.0", id: 5, method: "tools/list", params: {} } });
  check("mcp: a call without a session is refused", noSession.status === 400 && parse(noSession.text).error && parse(noSession.text).error.code === -32002);
  const badJson = await req("POST", "/mcp", { key: userKey, body: Buffer.from("{not json", "utf8") });
  check("mcp: malformed JSON is -32700", parse(badJson.text).error && parse(badJson.text).error.code === -32700);
  const getMcp = await req("GET", "/mcp", { key: userKey });
  check("mcp: GET /mcp is 405", getMcp.status === 405);

  // ── POST /api/chat/upload ───────────────────────────────────────────
  const boundary = "----phase-as-boundary-1";
  const up = await req("POST", "/api/chat/upload", {
    key: userKey,
    headers: { "content-type": "multipart/form-data; boundary=" + boundary },
    body: multipartBody(boundary, "hello.txt", "hello upload", "text/plain"),
  });
  const upBody = parse(up.text);
  check(
    "upload: a text file answers 200 with id + kind, never a server path",
    up.status === 200 && upBody.ok === true && typeof upBody.id === "string" && upBody.kind === "document" &&
      up.text.indexOf(TMP) === -1 && up.text.indexOf("/home/") === -1,
    "status=" + up.status + " " + up.text.slice(0, 200),
  );
  const markU = seenRequests.length;
  const upChat = await req("POST", "/v1/chat/completions", { key: userKey, body: { messages: [{ role: "user", content: "Say hello" }], attachments: [upBody.id] } });
  check("upload: chat with an attachment answers 200", upChat.status === 200, "status=" + upChat.status + " " + upChat.text.slice(0, 160));
  const upReq = seenRequests[seenRequests.length - 1];
  const upText = upReq ? upReq.messages.filter((m) => m.role === "user").map((m) => textOf(m)).join("\n") : "";
  check(
    "upload: the attachment text reaches the provider (parts, or flattened text when the provider has no media)",
    upText.indexOf("[Attachment: hello.txt]") !== -1 && upText.indexOf("hello upload") !== -1,
    JSON.stringify(upReq && upReq.messages),
  );
  void markU;
  const upBadId = await req("POST", "/v1/chat/completions", { key: userKey, body: { messages: [{ role: "user", content: "Say hello" }], attachments: ["deadbeefdeadbeefdeadbeefdeadbeefdeadbeefdeadbeefdeadbeefdeadbeef"] } });
  check(
    "upload: an unknown attachment id is a 404 (attachment_not_found), never a silent drop",
    upBadId.status === 404 && parse(upBadId.text).error && parse(upBadId.text).error.code === "attachment_not_found",
    "status=" + upBadId.status + " " + upBadId.text.slice(0, 160),
  );
  const upWrongType = await req("POST", "/api/chat/upload", { key: userKey, body: { file: "x" } });
  check("upload: a non-multipart body is a 415", upWrongType.status === 415);
  const upNoFile = await req("POST", "/api/chat/upload", {
    key: userKey,
    headers: { "content-type": "multipart/form-data; boundary=" + boundary },
    body: Buffer.from("--" + boundary + "--\r\n", "utf8"),
  });
  check("upload: a multipart body without a file part is a 400", upNoFile.status === 400);

  // ── GET / lists the new endpoints ───────────────────────────────────
  const root = await req("GET", "/", { key: userKey });
  const rootBody = parse(root.text);
  check(
    "routes: GET / lists the new endpoints",
    root.status === 200 && Array.isArray(rootBody.endpoints) &&
      rootBody.endpoints.indexOf("POST /v1/completions") !== -1 &&
      rootBody.endpoints.indexOf("POST /v1/embeddings") !== -1 &&
      rootBody.endpoints.indexOf("POST /mcp") !== -1 &&
      rootBody.endpoints.indexOf("POST /api/chat/upload") !== -1,
  );

  server.close();
  canned.close();
  console.log("phase-as: " + passed + " passed, " + failed + " failed");
  console.log("passed=" + passed + " failed=" + failed);
  if (failed > 0) process.exitCode = 1;
}

mainTest().catch((e) => {
  console.error("phase-as harness error: " + (e && e.stack ? e.stack : String(e)));
  process.exit(1);
});
