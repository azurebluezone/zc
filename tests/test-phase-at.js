// Tests for Phase AT (service mapping + DB service groups + routes).
// Boots the real server on PORT 5072 with a fresh temp DATA_DIR and a
// canned provider, then proves the service-group contract:
//   a. Boot seeds the three services (audio / video / image) with zero
//      mapped models; GET /api/admin/services lists them (admin-only).
//   b. An empty service: Phase AY honest chat-completion fallback
//      (mapped:false) — JSON body,
//      multipart body, asked alias, unknown alias, no alias.
//   c. Admin map/unmap: mapping a model to audio makes the route find
//      it (501 "not implemented for this provider" — the lookup now
//      succeeds, only the adapter is missing); an asked model that is
//      not mapped is a 400 naming the service; unmapping returns the
//      route to the empty-service 501. Mapping a second model proves
//      the future-model rule: add + map -> the route finds it, no code
//      change. Admin validation: unknown service 404, unknown model
//      404, non-admin 403.
//   d. Image service via evidence: supports_media = 1 + sync feeds
//      the mapping (seed row) and the image chat passes; clearing the
//      flag + sync removes the seed row and the image chat is a 400
//      again. An admin-mapped image model (no flag) also passes — the
//      admin decision, not the flag, is the gate.
//   e. Frontend shape: global fetch + FormData (exactly what a browser
//      frontend sends) uploads a file and calls the audio route.
//   f. GET / lists the new endpoints (video + admin services).
//
// Run: node tests/test-phase-at.js
"use strict";

const fs = require("fs");
const http = require("http");
const os = require("os");
const path = require("path");

const TEST_PORT = 5072;
const CANNED_PORT = 5186;
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "zc-phase-at-root-"));
const DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "zc-phase-at-data-"));
const DB_PATH = path.join(DATA_DIR, "models.db");
const REAL_MODEL = "minimaxai/minimax-m3.1-flash";
const SECOND_MODEL = "nvidia/nemotron-3.5-bolt-e4b";
const REAL_NAMES = [
  "nvidia/nemotron-3-nano-omni-30b-a3b-reasoning",
  SECOND_MODEL,
  REAL_MODEL,
  "google/gemma-4-31b-it",
  "stepfun-ai/step-5-preview",
  "nvidia/nemotron-3.5-lightning-30b-a3b",
];
const ALIAS = "team-sync";
const SECOND_ALIAS = "code-arch";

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

const seenRequests = [];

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
    if (req.method === "POST" && req.url === "/v1/chat/completions") {
      const messages = Array.isArray(body.messages) ? body.messages : [];
      seenRequests.push({ model: body.model || "", messages });
      const allText = messages.map((m) => textOf(m)).join("\n");
      const content = "ECHO: " + JSON.stringify(messages.map((m) => m.role + ":" + textOf(m).slice(0, 500)));
      void allText;
      return send(200, {
        id: "chatcmpl-canned",
        object: "chat.completion",
        created: 0,
        model: REAL_MODEL,
        choices: [{ index: 0, message: { role: "assistant", content, tool_calls: null }, finish_reason: "stop" }],
        usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
      });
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

async function mainTest() {
  await new Promise((resolve) => canned.listen(CANNED_PORT, "127.0.0.1", resolve));
  const server = await main();
  check("gateway boots", await waitHealth(TEST_PORT, 30000));

  const admin = state.auth.createUser({ name: "phaseat-admin", role: "admin" });
  const user = state.auth.createUser({ name: "phaseat-user", role: "user" });
  check("test users created", admin.ok && user.ok);
  const adminKey = admin.apiKey;
  const userKey = user.apiKey;

  // ── a. boot seeds the three services, empty ──────────────────────
  const svc = await req("GET", "/api/admin/services", { key: adminKey });
  const svcBody = parse(svc.text);
  check("a: GET /api/admin/services answers 200", svc.status === 200, "status=" + svc.status);
  const names = (svcBody.services || []).map((s) => s.service).sort();
  check("a: the three services exist (audio, image, video)", JSON.stringify(names) === JSON.stringify(["audio", "image", "video"]), JSON.stringify(names));
  check(
    "a: every service starts with zero mapped models",
    (svcBody.services || []).every((s) => Array.isArray(s.models) && s.models.length === 0),
    svc.text.slice(0, 300),
  );
  check(
    "a: each service carries its parameters (input + model)",
    (svcBody.services || []).every((s) => s.params && typeof s.params.input === "string" && typeof s.params.model === "string"),
    svc.text.slice(0, 300),
  );
  const svcUser = await req("GET", "/api/admin/services", { key: userKey });
  check("a: a non-admin listing services is a 403", svcUser.status === 403, "status=" + svcUser.status);

  // ── b. an empty service: Phase AY honest chat fallback ───────────
  const trans = await req("POST", "/v1/audio/transcriptions", { key: userKey, body: { model: ALIAS } });
  const transBody = parse(trans.text);
  check(
    "b: transcriptions with an asked alias is the honest fallback (mapped:false)",
    trans.status === 200 && transBody.mapped === false && transBody.fallback === "chat-completion" &&
      transBody.service === "audio" && typeof transBody.answer === "string",
    "status=" + trans.status + " " + trans.text.slice(0, 200),
  );
  const transNoModel = await req("POST", "/v1/audio/transcriptions", { key: userKey, body: {} });
  check(
    "b: transcriptions with no model is the same fallback",
    transNoModel.status === 200 && parse(transNoModel.text).mapped === false &&
      parse(transNoModel.text).service === "audio",
    "status=" + transNoModel.status + " " + transNoModel.text.slice(0, 160),
  );
  const transBad = await req("POST", "/v1/audio/transcriptions", { key: userKey, body: { model: "no-such-model" } });
  check(
    "b: transcriptions with an unknown alias is 404 (Phase AY: no silent substitution)",
    transBad.status === 404 && parse(transBad.text).error && parse(transBad.text).error.code === "model_not_found",
    "status=" + transBad.status + " " + transBad.text.slice(0, 160),
  );
  const speech = await req("POST", "/v1/audio/speech", { key: userKey, body: { model: ALIAS, input: "hello" } });
  check(
    "b: speech with an asked alias is the honest fallback",
    speech.status === 200 && parse(speech.text).mapped === false && parse(speech.text).service === "audio",
    "status=" + speech.status + " " + speech.text.slice(0, 160),
  );
  const video = await req("POST", "/v1/video/generations", { key: userKey, body: { model: ALIAS, prompt: "a cat" } });
  check(
    "b: video generations with no mapping is the honest fallback",
    video.status === 200 && parse(video.text).mapped === false && parse(video.text).service === "video",
    "status=" + video.status + " " + video.text.slice(0, 160),
  );
  // Multipart transcriptions: the model field travels as a text part.
  const form = new FormData();
  form.append("file", new Blob(["fake audio bytes"], { type: "audio/mpeg" }), "test.mp3");
  form.append("model", ALIAS);
  const transMulti = await fetch("http://127.0.0.1:" + TEST_PORT + "/v1/audio/transcriptions", {
    method: "POST",
    headers: { "x-api-key": userKey, connection: "close" },
    body: form,
  });
  const transMultiText = await transMulti.text();
  check(
    "b: multipart transcriptions with a model field is the same fallback",
    transMulti.status === 200 && parse(transMultiText).mapped === false &&
      parse(transMultiText).service === "audio",
    "status=" + transMulti.status + " " + transMultiText.slice(0, 160),
  );

  // ── c. admin map/unmap + the future-model rule ───────────────────
  const mapBadSvc = await req("POST", "/api/admin/services/nope/models", { key: adminKey, body: { provider: "custom_1", model: REAL_MODEL } });
  check("c: mapping an unknown service is a 404 unknown-service", mapBadSvc.status === 404 && parse(mapBadSvc.text).error === "unknown-service", "status=" + mapBadSvc.status);
  const mapBadModel = await req("POST", "/api/admin/services/audio/models", { key: adminKey, body: { provider: "custom_1", model: "no-such-model" } });
  check("c: mapping an unknown model is a 404 model-not-served", mapBadModel.status === 404 && parse(mapBadModel.text).error === "model-not-served", "status=" + mapBadModel.status);
  const mapUser = await req("POST", "/api/admin/services/audio/models", { key: userKey, body: { provider: "custom_1", model: REAL_MODEL } });
  check("c: a non-admin mapping a model is a 403", mapUser.status === 403, "status=" + mapUser.status);
  const map = await req("POST", "/api/admin/services/audio/models", { key: adminKey, body: { provider: "custom_1", model: REAL_MODEL } });
  const mapBody = parse(map.text);
  check(
    "c: admin maps a model to audio (200, admin source, created)",
    map.status === 200 && mapBody.ok === true && mapBody.source === "admin" && mapBody.created === true,
    "status=" + map.status + " " + map.text.slice(0, 200),
  );
  const svcAfter = parse((await req("GET", "/api/admin/services", { key: adminKey })).text);
  const audioAfter = (svcAfter.services || []).find((s) => s.service === "audio");
  check(
    "c: the audio service now lists the mapped model",
    !!audioAfter && audioAfter.models.length === 1 && audioAfter.models[0].model === REAL_MODEL && audioAfter.models[0].source === "admin",
    JSON.stringify(audioAfter),
  );
  const transMapped = await req("POST", "/v1/audio/transcriptions", { key: userKey, body: { model: ALIAS } });
  check(
    "c: with a model mapped, transcriptions no longer says the service is empty — it fails on the missing adapter",
    transMapped.status === 501 && parse(transMapped.text).error && parse(transMapped.text).error.message === "audio transcription is not implemented for this provider",
    "status=" + transMapped.status + " " + transMapped.text.slice(0, 200),
  );
  const transOther = await req("POST", "/v1/audio/transcriptions", { key: userKey, body: { model: SECOND_ALIAS } });
  check(
    "c: an asked model that is not mapped to audio is a 400 naming the service",
    transOther.status === 400 && parse(transOther.text).error && parse(transOther.text).error.message === "model " + SECOND_ALIAS + " is not mapped to the audio service",
    "status=" + transOther.status + " " + transOther.text.slice(0, 200),
  );
  // Future-model rule: map a second model — the route finds it at once.
  const map2 = await req("POST", "/api/admin/services/audio/models", { key: adminKey, body: { provider: "custom_1", model: SECOND_MODEL } });
  check("c: admin maps a second model to audio", map2.status === 200 && parse(map2.text).ok === true, "status=" + map2.status);
  const transSecond = await req("POST", "/v1/audio/transcriptions", { key: userKey, body: { model: SECOND_ALIAS } });
  check(
    "c: the newly mapped second model is found by the route with no code change (future-model rule)",
    transSecond.status === 501 && parse(transSecond.text).error && parse(transSecond.text).error.message === "audio transcription is not implemented for this provider",
    "status=" + transSecond.status + " " + transSecond.text.slice(0, 200),
  );
  const unmap2 = await req("DELETE", "/api/admin/services/audio/models", { key: adminKey, body: { provider: "custom_1", model: SECOND_MODEL } });
  check("c: admin unmaps the second model", unmap2.status === 200 && parse(unmap2.text).ok === true, "status=" + unmap2.status);
  const transSecondGone = await req("POST", "/v1/audio/transcriptions", { key: userKey, body: { model: SECOND_ALIAS } });
  check(
    "c: after unmapping, the second alias is a 400 again",
    transSecondGone.status === 400 && parse(transSecondGone.text).error && parse(transSecondGone.text).error.message === "model " + SECOND_ALIAS + " is not mapped to the audio service",
    "status=" + transSecondGone.status + " " + transSecondGone.text.slice(0, 200),
  );
  const unmap1 = await req("DELETE", "/api/admin/services/audio/models", { key: adminKey, body: { provider: "custom_1", model: REAL_MODEL } });
  check("c: admin unmaps the first model", unmap1.status === 200 && parse(unmap1.text).ok === true, "status=" + unmap1.status);
  const transEmpty = await req("POST", "/v1/audio/transcriptions", { key: userKey, body: { model: ALIAS } });
  check(
    "c: after unmapping everything, the route is back to the honest fallback",
    transEmpty.status === 200 && parse(transEmpty.text).mapped === false,
    "status=" + transEmpty.status + " " + transEmpty.text.slice(0, 200),
  );
  const unmapMissing = await req("DELETE", "/api/admin/services/audio/models", { key: adminKey, body: { provider: "custom_1", model: REAL_MODEL } });
  check("c: unmapping a model that is not mapped is a 404", unmapMissing.status === 404, "status=" + unmapMissing.status);

  // ── d. image service: evidence feeds the mapping, admin decides ──
  const imgMsg = [{ role: "user", content: [{ type: "text", text: "What is in this image?" }, { type: "image_url", image_url: { url: "data:image/png;base64,iVBORw0KGgo=" } }] }];
  const imgNo = await req("POST", "/v1/chat/completions", { key: userKey, body: { messages: imgMsg } });
  check(
    "d: image input with no mapped image model completes via honest placeholder (Phase AY)",
    imgNo.status === 200 &&
      JSON.stringify(seenRequests[seenRequests.length - 1].messages).includes("no image model is mapped") &&
      !JSON.stringify(seenRequests[seenRequests.length - 1].messages).includes("image_url"),
    "status=" + imgNo.status + " " + imgNo.text.slice(0, 160),
  );
  // Admin decision without evidence: map the model, the gate passes.
  await req("POST", "/api/admin/services/image/models", { key: adminKey, body: { provider: "custom_1", model: REAL_MODEL } });
  const imgAdmin = await req("POST", "/v1/chat/completions", { key: userKey, body: { messages: imgMsg } });
  check("d: image input with an admin-mapped model answers 200", imgAdmin.status === 200, "status=" + imgAdmin.status + " " + imgAdmin.text.slice(0, 160));
  const imgAdminReq = seenRequests[seenRequests.length - 1];
  check(
    "d: the image_url part reaches the provider (not stripped)",
    !!imgAdminReq && imgAdminReq.messages.some((m) => Array.isArray(m.content) && m.content.some((p) => p.type === "image_url")),
    JSON.stringify(imgAdminReq && imgAdminReq.messages),
  );
  await req("DELETE", "/api/admin/services/image/models", { key: adminKey, body: { provider: "custom_1", model: REAL_MODEL } });
  const imgUnmapped = await req("POST", "/v1/chat/completions", { key: userKey, body: { messages: imgMsg } });
  check("d: after unmapping, the same image completes via placeholder again",
    imgUnmapped.status === 200 &&
    JSON.stringify(seenRequests[seenRequests.length - 1].messages).includes("no image model is mapped"));
  // Evidence path: the flag feeds the mapping at sync time.
  state.db.prepare("UPDATE models SET supports_media = 1 WHERE name = ? AND provider = ?").run(REAL_MODEL, "custom_1");
  const sync1 = syncServiceMappings(state.db);
  check("d: the sync feeds one seed mapping from the flag", sync1.added === 1 && sync1.removed === 0, JSON.stringify(sync1));
  const svcImg = parse((await req("GET", "/api/admin/services", { key: adminKey })).text);
  const imageSvc = (svcImg.services || []).find((s) => s.service === "image");
  check(
    "d: the image service lists the seed row (source seed)",
    !!imageSvc && imageSvc.models.length === 1 && imageSvc.models[0].source === "seed" && imageSvc.models[0].model === REAL_MODEL,
    JSON.stringify(imageSvc),
  );
  const imgSeed = await req("POST", "/v1/chat/completions", { key: userKey, body: { messages: imgMsg } });
  check("d: image input with the seed mapping answers 200", imgSeed.status === 200, "status=" + imgSeed.status);
  // A seed row whose evidence is gone is removed by the sync.
  state.db.prepare("UPDATE models SET supports_media = NULL WHERE name = ? AND provider = ?").run(REAL_MODEL, "custom_1");
  const sync2 = syncServiceMappings(state.db);
  check("d: the sync removes the seed row whose evidence is gone", sync2.added === 0 && sync2.removed === 1, JSON.stringify(sync2));
  const imgGone = await req("POST", "/v1/chat/completions", { key: userKey, body: { messages: imgMsg } });
  check("d: with the evidence gone, the same image completes via placeholder again",
    imgGone.status === 200 &&
    JSON.stringify(seenRequests[seenRequests.length - 1].messages).includes("no image model is mapped"));
  // An admin row survives the sync even when its evidence is gone.
  await req("POST", "/api/admin/services/image/models", { key: adminKey, body: { provider: "custom_1", model: REAL_MODEL } });
  const sync3 = syncServiceMappings(state.db);
  check("d: the sync never removes an admin row", sync3.removed === 0, JSON.stringify(sync3));
  const imgAdmin2 = await req("POST", "/v1/chat/completions", { key: userKey, body: { messages: imgMsg } });
  check("d: the admin-mapped image model still answers 200 after a sync", imgAdmin2.status === 200, "status=" + imgAdmin2.status);
  await req("DELETE", "/api/admin/services/image/models", { key: adminKey, body: { provider: "custom_1", model: REAL_MODEL } });

  // ── e. frontend shape: fetch + FormData upload ───────────────────
  const upForm = new FormData();
  upForm.append("file", new Blob(["hello upload"], { type: "text/plain" }), "hello.txt");
  const upRes = await fetch("http://127.0.0.1:" + TEST_PORT + "/api/chat/upload", {
    method: "POST",
    headers: { "x-api-key": userKey, connection: "close" },
    body: upForm,
  });
  const upBody = parse(await upRes.text());
  check(
    "e: a FormData upload answers 200 with id + kind, never a server path",
    upRes.status === 200 && upBody.ok === true && typeof upBody.id === "string" && upBody.kind === "document" && upBody.id.length === 64,
    "status=" + upRes.status + " " + JSON.stringify(upBody).slice(0, 200),
  );
  const upChat = await req("POST", "/v1/chat/completions", { key: userKey, body: { messages: [{ role: "user", content: "Say hello" }], attachments: [upBody.id] } });
  check("e: chat with the uploaded attachment answers 200", upChat.status === 200, "status=" + upChat.status);

  // ── f. GET / lists the new endpoints ─────────────────────────────
  const root = await req("GET", "/", {});
  const rootBody = parse(root.text);
  check(
    "f: GET / lists the video route",
    Array.isArray(rootBody.endpoints) && rootBody.endpoints.some((e) => e.indexOf("/v1/video/generations") !== -1),
    JSON.stringify(rootBody.endpoints),
  );
  check(
    "f: GET / lists the admin service routes",
    Array.isArray(rootBody.endpoints) && rootBody.endpoints.some((e) => e.indexOf("/api/admin/services") !== -1),
    JSON.stringify(rootBody.endpoints),
  );

  console.log("phase-at: " + passed + " passed, " + failed + " failed");
  console.log("passed=" + passed + " failed=" + failed);
  try { server.close(); } catch (_) { /* already closed */ }
  try { canned.close(); } catch (_) { /* already closed */ }
  process.exit(failed === 0 ? 0 : 1);
}

mainTest().catch((e) => {
  console.error("phase-at crashed: " + (e && e.stack ? e.stack : e));
  process.exit(1);
});
