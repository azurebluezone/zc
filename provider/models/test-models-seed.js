"use strict";
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { DatabaseSync } = require("node:sqlite");
const s = require("./models-seed.js");

assert.deepEqual(s.parseModelsEnv(""), []);
assert.deepEqual(s.parseModelsEnv("a=>a1, b:b1, c"), [
  { name: "a", apiModel: "a1" },
  { name: "b", apiModel: "b1" },
  "c",
]);
assert.deepEqual(s.parseCustomModelsEnv("qwen2:0.5b"), ["qwen2:0.5b"]);
assert.deepEqual(s.parseCustomModelsEnv("x=>y, z"), [{ name: "x", apiModel: "y" }, "z"]);

const schema = fs.readFileSync(
  path.join(__dirname, "..", "..", "lib", "foundation", "db-schema.sql"),
  "utf8"
);
const db = new DatabaseSync(":memory:");
db.exec(schema);

const providers1 = [
  { id: "opencode", name: "OpenCode", type: "openai", priority: 6, models: s.parseModelsEnv("a=>a1, b:b1") },
  { id: "groq", name: "Groq", type: "openai", priority: 2, models: s.parseModelsEnv("c") },
];
assert.equal(s.modelKind("plain-model"), "chat");
assert.equal(s.modelKind({ name: "text-embedding-3", apiModel: "text-embedding-3" }), "other");
assert.equal(s.modelKind({ name: "x", apiModel: "x", type: "other" }), "other");
assert.equal(s.providerDisplayName("opencode", { name: "OpenCode" }), "OpenCode");
assert.equal(s.providerDisplayName("custom_1", { socketPath: "/tmp/llama.sock" }), "llama UDS");
assert.equal(s.providerDisplayName("ollama", { socketPath: "/tmp/model.sock" }), "model UDS");

const r1 = s.seedModels({ db, providers: providers1 });
assert.deepEqual(r1, { ok: true, synced: 3, staleDeleted: 0, pinnedKept: 0 });
assert.equal(db.prepare("SELECT COUNT(*) c FROM models").get().c, 3);
assert.equal(
  db.prepare("SELECT api_model FROM models WHERE provider='opencode' AND name='a'").get().api_model,
  "a1"
);
assert.equal(
  db.prepare("SELECT type FROM models WHERE provider='opencode' AND name='a'").get().type,
  "chat"
);
assert.equal(
  db.prepare("SELECT provider_name FROM models WHERE provider='opencode' AND name='a'").get().provider_name,
  "OpenCode"
);

db.prepare(
  "INSERT INTO models (provider, name, api_model, pinned, updated_at) VALUES ('old', 'pinned-model', 'pinned-model', 1, 0)"
).run();
db.prepare("UPDATE models SET updated_at = 0 WHERE COALESCE(pinned,0) = 0").run();

const providers2 = [
  { id: "opencode", name: "OpenCode", type: "openai", priority: 6, models: s.parseModelsEnv("a=>a2, b:b1") },
  { id: "groq", name: "Groq", type: "openai", priority: 2, models: [] },
];
const r2 = s.seedModels({ db, providers: providers2 });
assert.equal(r2.ok, true);
assert.equal(r2.synced, 2);
assert.equal(r2.staleDeleted, 1);
assert.equal(r2.pinnedKept, 1);
assert.equal(db.prepare("SELECT COUNT(*) c FROM models").get().c, 3);
assert.equal(
  db.prepare("SELECT api_model FROM models WHERE provider='opencode' AND name='a'").get().api_model,
  "a2"
);
assert.equal(
  db.prepare("SELECT COUNT(*) c FROM models WHERE name='c'").get().c,
  0
);
assert.equal(
  db.prepare("SELECT COUNT(*) c FROM models WHERE name='pinned-model'").get().c,
  1
);

const rDisabled = s.seedModels({
  db,
  providers: [{ id: "off", name: "Off", models: ["z"] , enabled: false }],
});
assert.equal(rDisabled.synced, 0);
assert.equal(db.prepare("SELECT COUNT(*) c FROM models WHERE name='z'").get().c, 0);

// Phase AQ (audit D-16): a disabled provider's PRE-EXISTING rows survive
// the next seed. The old code deleted every stale non-pinned row, so a
// disable wiped the provider's models on reboot; now the prune is
// scoped to the providers that took part in the run.
db.prepare(
  "INSERT INTO models (provider, name, api_model, pinned, updated_at) VALUES ('off2', 'kept-model', 'kept-model', 0, 0)"
).run();
const rKeep = s.seedModels({
  db,
  providers: [{ id: "opencode", name: "OpenCode", type: "openai", priority: 6, models: s.parseModelsEnv("a=>a2, b:b1") }],
});
assert.equal(rKeep.ok, true);
assert.equal(
  db.prepare("SELECT COUNT(*) c FROM models WHERE provider='off2' AND name='kept-model'").get().c,
  1,
  "disabled provider's rows survive the seed",
);
// And a disabled MODEL of an enabled provider survives too.
db.prepare("UPDATE models SET enabled = 0 WHERE provider='opencode' AND name='b'").run();
db.prepare("UPDATE models SET updated_at = 0 WHERE provider='opencode' AND name='b'").run();
const rKeepModel = s.seedModels({
  db,
  providers: [{ id: "opencode", name: "OpenCode", type: "openai", priority: 6, models: s.parseModelsEnv("a=>a2") }],
});
assert.equal(
  db.prepare("SELECT COUNT(*) c FROM models WHERE provider='opencode' AND name='b'").get().c,
  1,
  "admin-disabled model rows survive the seed",
);

const r3 = s.seedModels({ db, providers: [] });
assert.deepEqual(r3, { ok: false, reason: "no-models-in-env", synced: 0, staleDeleted: 0, pinnedKept: 0 });

assert.throws(() => s.seedModels({ db: null, providers: [] }), /no db handle/);
assert.throws(
  () => s.seedModels({ db, providers: [{ id: "x", models: [{ name: "", apiModel: "" }] }] }),
  /without name/
);

db.close();
console.log("models-seed tests: all pass");
