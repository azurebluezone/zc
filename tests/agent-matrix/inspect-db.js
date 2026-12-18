"use strict";
/* Read-only inspection of data/models.db (agents, models, providers, users). */
const path = require("node:path");
const { DatabaseSync } = require("node:sqlite");

const dbPath = process.argv[2] || path.join(__dirname, "..", "..", "data", "models.db");
const db = new DatabaseSync(dbPath, { readOnly: true });

function short(o, n = 70) {
  const c = { ...o };
  for (const k of Object.keys(c)) {
    if (typeof c[k] === "string" && c[k].length > n) c[k] = c[k].slice(0, n) + "…";
  }
  return c;
}

const out = {};
out.agents = db
  .prepare("SELECT id,name,role,expertise,model,priority,enabled FROM agents")
  .all();
out.models = db
  .prepare("SELECT * FROM models")
  .all()
  .map((r) => {
    const c = { ...r };
    if (c.api_key) c.api_key = "***";
    if (c.key) c.key = "***";
    return short(c, 40);
  });
out.providers = db.prepare("SELECT * FROM providers").all().map((r) => {
  const c = { ...r };
  for (const k of Object.keys(c)) if (/key|secret|token/i.test(k)) c[k] = c[k] ? "***" : c[k];
  return short(c, 45);
});
out.users = db.prepare("SELECT id,email,role FROM users").all();
try {
  out.service_groups = db.prepare("SELECT * FROM service_groups").all();
  out.service_models = db.prepare("SELECT * FROM service_models").all();
} catch (e) {
  out.service_error = e.message;
}
try {
  out.settings = db.prepare("SELECT * FROM settings").all().map((r) => short(r, 90));
} catch (e) {
  out.settings_error = e.message;
}
console.log(JSON.stringify(out, null, 1));
