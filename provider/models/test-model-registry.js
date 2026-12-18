"use strict";
const assert = require("node:assert/strict");
const { DatabaseSync } = require("node:sqlite");
const m = require("./model-registry.js");

const db = new DatabaseSync(":memory:");
db.exec(`
  CREATE TABLE models (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    provider TEXT NOT NULL, name TEXT NOT NULL, api_model TEXT NOT NULL,
    enabled INTEGER DEFAULT 1,
    supports_tools INTEGER DEFAULT NULL,
    supports_media INTEGER DEFAULT NULL,
    supports_stream INTEGER DEFAULT NULL,
    UNIQUE(provider, name)
  );
  INSERT INTO models (provider, name, api_model, supports_tools, supports_media, supports_stream)
    VALUES ('p1', 'model-a', 'model-a', 1, NULL, 0),
           ('p1', 'model-b', 'model-b', 0, 0, 0);
`);

const served = ["model-a", "model-b"];

assert.deepEqual(m.resolveModel({ served, preferred: "model-a", envModel: "model-b" }), { ok: true, model: "model-a" });
assert.deepEqual(m.resolveModel({ served, preferred: "model-x", envModel: "model-b" }), { ok: true, model: "model-b" });
assert.deepEqual(m.resolveModel({ served, preferred: "model-x", envModel: "model-y" }), { ok: false, reason: "model-not-found" });
assert.deepEqual(m.resolveModel({ served: [], preferred: "model-a", envModel: "" }), { ok: false, reason: "model-not-found" });
assert.deepEqual(m.resolveModel({ served, preferred: "", envModel: "model-b" }), { ok: true, model: "model-b" });

assert.deepEqual(m.resolveUtilityModel({ served, envModel: "model-a" }), { ok: true, model: "model-a" });
assert.deepEqual(m.resolveUtilityModel({ served, envModel: "" }), { ok: false, reason: "model-not-found" });
assert.deepEqual(m.resolveUtilityModel({ served: [], envModel: "" }), { ok: false, reason: "model-not-found" });

assert.equal(m.supportsCapability({ db, providerId: "p1", modelName: "model-a", mode: "tools" }), true);
assert.equal(m.supportsCapability({ db, providerId: "p1", modelName: "model-a", mode: "media" }), false);
assert.equal(m.supportsCapability({ db, providerId: "p1", modelName: "model-a", mode: "stream" }), false);
assert.equal(m.supportsCapability({ db, providerId: "p1", modelName: "model-b", mode: "tools" }), false);
assert.equal(m.supportsCapability({ db, providerId: "p1", modelName: "model-missing", mode: "tools" }), false);
assert.equal(m.supportsCapability({ db: null, providerId: "p1", modelName: "model-a", mode: "tools" }), false);
assert.equal(m.supportsCapability({ db, providerId: "p1", modelName: "model-a", mode: "bogus" }), false);

const noTable = new DatabaseSync(":memory:");
assert.equal(m.supportsCapability({ db: noTable, providerId: "p1", modelName: "model-a", mode: "tools" }), false);

assert.deepEqual(
  m.capabilitiesFor({ base: { tools: true, media: false, stream: true }, db, providerId: "p1", modelName: "model-a" }),
  { tools: true, media: false, stream: false }
);
assert.deepEqual(
  m.capabilitiesFor({ base: { tools: true, media: true, stream: true }, db, providerId: "p1", modelName: "model-b" }),
  { tools: false, media: false, stream: false }
);

// Phase AT: media is the "image" service mapping, not the flag.
// model-a has supports_media NULL, so it is not mapped at first —
// even with base media true. Mapping it (admin row) turns media on;
// unmapping turns it off again.
const sm = require("../../lib/service-mapping.js");
sm.ensureServiceTables(db);
assert.deepEqual(
  m.capabilitiesFor({ base: { tools: true, media: true, stream: true }, db, providerId: "p1", modelName: "model-a" }),
  { tools: true, media: false, stream: false }
);
assert.deepEqual(sm.mapModel(db, "image", "p1", "model-a"), { ok: true, service: "image", provider: "p1", model: "model-a", source: "admin", created: true });
assert.deepEqual(
  m.capabilitiesFor({ base: { tools: true, media: true, stream: true }, db, providerId: "p1", modelName: "model-a" }),
  { tools: true, media: true, stream: false }
);
assert.deepEqual(sm.unmapModel(db, "image", "p1", "model-a"), { ok: true, service: "image", provider: "p1", model: "model-a", deleted: 1 });
assert.deepEqual(
  m.capabilitiesFor({ base: { tools: true, media: true, stream: true }, db, providerId: "p1", modelName: "model-a" }),
  { tools: true, media: false, stream: false }
);
// The flag feeds the mapping at sync time: set supports_media = 1,
// sync, and the seed row appears — the capability follows the mapping.
db.prepare("UPDATE models SET supports_media = 1 WHERE provider = 'p1' AND name = 'model-a'").run();
assert.deepEqual(sm.syncServiceMappings(db), { added: 1, removed: 0 });
assert.deepEqual(
  m.capabilitiesFor({ base: { tools: true, media: true, stream: true }, db, providerId: "p1", modelName: "model-a" }),
  { tools: true, media: true, stream: false }
);
db.prepare("UPDATE models SET supports_media = NULL WHERE provider = 'p1' AND name = 'model-a'").run();
assert.deepEqual(sm.syncServiceMappings(db), { added: 0, removed: 1 });
assert.deepEqual(
  m.capabilitiesFor({ base: { tools: true, media: true, stream: true }, db, providerId: "p1", modelName: "model-a" }),
  { tools: true, media: false, stream: false }
);

db.close();
noTable.close();
console.log("model-registry tests: all pass");
