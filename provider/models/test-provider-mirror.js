"use strict";
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { DatabaseSync } = require("node:sqlite");
const pm = require("./provider-mirror.js");
const { parseCustomModelsEnv } = require("./models-seed.js");

assert.equal(pm.serializeModelList(["a", { name: "b", apiModel: "b1" }]), "a,b=>b1");
assert.equal(pm.serializeModelList([]), "");
assert.deepEqual(
  parseCustomModelsEnv(pm.serializeModelList(["a", { name: "b", apiModel: "b1" }])),
  ["a", { name: "b", apiModel: "b1" }]
);

assert.equal(pm.isLoopbackHost("localhost"), true);
assert.equal(pm.isLoopbackHost("127.0.0.1"), true);
assert.equal(pm.isLoopbackHost("127.0.0.9"), true);
assert.equal(pm.isLoopbackHost("LOCALHOST."), true);
assert.equal(pm.isLoopbackHost("example.com"), false);
assert.equal(pm.isLoopbackUrl("http://127.0.0.1:11434/v1"), true);
assert.equal(pm.isLoopbackUrl("unix:///tmp/x.sock"), true);
assert.equal(pm.isLoopbackUrl("https://api.example.com/v1"), false);

assert.equal(pm.providerRequiresKey({ socketPath: "/tmp/x.sock" }), false);
assert.equal(pm.providerRequiresKey({ type: "llamacpp" }), false);
assert.equal(pm.providerRequiresKey({ baseUrl: "http://127.0.0.1:11434/v1" }), false);
assert.equal(pm.providerRequiresKey({ baseUrl: "https://api.example.com/v1" }), true);
assert.equal(pm.providerRequiresKey({ requiresKey: false, baseUrl: "https://api.example.com/v1" }), false);
assert.equal(pm.providerRequiresKey({ requiresKey: true, socketPath: "/tmp/x.sock" }), true);

const schema = fs.readFileSync(
  path.join(__dirname, "..", "..", "lib", "foundation", "db-schema.sql"),
  "utf8"
);
const db = new DatabaseSync(":memory:");
db.exec(schema);

const now = Date.now();
db.prepare(
  "INSERT INTO providers (id, name, type, base_url, api_key, models, socket_path, priority, enabled, requires_key, source, created_at, updated_at) VALUES ('custom1', 'Custom One', 'openai', 'https://custom.example/v1', 'ENC-XXX', 'old', '', 5, 1, 1, 'db', ?, ?)"
).run(now, now);
db.prepare(
  "INSERT INTO providers (id, name, type, base_url, api_key, models, socket_path, priority, enabled, requires_key, source, created_at, updated_at) VALUES ('opencode', 'OpenCode', 'openai', 'https://old.example/v1', '', 'a', '', 6, 1, 1, 'env', ?, ?)"
).run(now, now);
db.prepare(
  "INSERT INTO providers (id, name, type, base_url, api_key, models, socket_path, priority, enabled, requires_key, source, created_at, updated_at) VALUES ('gone', 'Gone', 'openai', '', '', '', '', 99, 1, 0, 'env', ?, ?)"
).run(now, now);
db.prepare(
  "INSERT INTO providers (id, name, type, base_url, api_key, models, socket_path, priority, enabled, requires_key, source, created_at, updated_at) VALUES ('gone-db', 'Gone DB', 'openai', '', 'ENC-YYY', '', '', 99, 1, 0, 'db', ?, ?)"
).run(now, now);

const r = pm.syncProviders({
  db,
  providers: [
    { id: "opencode", name: "OpenCode", type: "openai", baseUrl: "https://opencode.ai/zen/v1", priority: 6, enabled: true, models: ["a", { name: "b", apiModel: "b1" }] },
    { id: "custom1", name: "CHANGED", type: "openai", baseUrl: "https://changed.example/v1", priority: 5, enabled: true, models: ["x"] },
    { id: "brand-new", name: "Brand New", type: "openai", baseUrl: "https://new.example/v1", priority: 7, enabled: true, models: [] },
  ],
});
assert.deepEqual(r, { ok: true, inserted: 1, updatedEnv: 1, updatedDb: 1, staleDeleted: 1 });

const oc = db.prepare("SELECT * FROM providers WHERE id='opencode'").get();
assert.equal(oc.base_url, "https://opencode.ai/zen/v1");
assert.equal(oc.models, "a,b=>b1");
assert.equal(oc.api_key, "");

const c1 = db.prepare("SELECT * FROM providers WHERE id='custom1'").get();
assert.equal(c1.api_key, "ENC-XXX");
assert.equal(c1.base_url, "https://custom.example/v1");
assert.equal(c1.name, "Custom One");
assert.equal(c1.models, "x");

const bn = db.prepare("SELECT * FROM providers WHERE id='brand-new'").get();
assert.equal(bn.source, "env");
assert.equal(bn.api_key, "");
assert.equal(db.prepare("SELECT COUNT(*) c FROM providers WHERE id='gone'").get().c, 0);
assert.equal(db.prepare("SELECT COUNT(*) c FROM providers WHERE id='gone-db'").get().c, 1);

const loaded = pm.loadDbProviders({ db });
assert.equal(loaded.length, 2);
const loadedCustom = loaded.find((p) => p.id === "custom1");
assert.equal(loadedCustom.hasKey, true);
assert.deepEqual(loadedCustom.models, ["x"]);
assert.equal(loadedCustom.source, "db");
assert.equal("api_key" in loadedCustom, false);
assert.equal(loaded.some((p) => p.id === "opencode"), false);
assert.equal(loaded.some((p) => p.id === "brand-new"), false);

assert.throws(() => pm.syncProviders({ db: null, providers: [] }), /no db handle/);
assert.throws(() => pm.loadDbProviders({ db: null }), /no db handle/);

db.close();
console.log("provider-mirror tests: all pass");
