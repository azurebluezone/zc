// Tests for modules/auth/auth.js — users, api keys, sessions.
// In-memory SQLite DB + the real schema file; a fake clock for expiry.
"use strict";

const fs = require("fs");
const path = require("path");
const { DatabaseSync } = require("node:sqlite");
const { hashKey, createAuth } = require("./auth");

let passed = 0;
let failed = 0;
function check(name, cond) {
  if (cond) {
    passed += 1;
  } else {
    failed += 1;
    console.error("FAIL: " + name);
  }
}

function main() {
  const db = new DatabaseSync(":memory:");
  const schema = fs.readFileSync(path.join(__dirname, "..", "..", "lib", "foundation", "db-schema.sql"), "utf8");
  db.exec(schema);
  let clock = 1000000;
  const auth = createAuth({ db, now: () => clock });

  // createUser: key shown once, hash stored, plaintext never in the DB.
  const created = auth.createUser({ name: "alice", role: "user" });
  check("create user", created.ok && created.user.name === "alice" && created.user.role === "user");
  check("key format", typeof created.apiKey === "string" && created.apiKey.startsWith("zc_"));
  const stored = db.prepare("SELECT * FROM users WHERE id = ?").get(created.user.id);
  check("hash stored, not plaintext", stored.api_key_hash === hashKey(created.apiKey) && stored.api_key_hash !== created.apiKey);
  const dump = JSON.stringify(db.prepare("SELECT * FROM users").all());
  check("plaintext key nowhere in the table", !dump.includes(created.apiKey));
  check("bad name rejected", !auth.createUser({ name: "   " }).ok);
  check("bad role rejected", !auth.createUser({ name: "bob", role: "root" }).ok);

  // verifyApiKey: good, bad, disabled.
  const good = auth.verifyApiKey(created.apiKey);
  check("verify good key", good.ok && good.user.id === created.user.id);
  check("verify bad key", !auth.verifyApiKey("zc_nope").ok);
  check("verify empty key", !auth.verifyApiKey("").ok);
  auth.updateUser(created.user.id, { enabled: false });
  check("disabled user cannot use key", auth.verifyApiKey(created.apiKey).reason === "user-disabled");
  auth.updateUser(created.user.id, { enabled: true });
  check("re-enabled user can use key", auth.verifyApiKey(created.apiKey).ok);

  // seedAdminUser: first boot creates, second does not.
  const db2 = new DatabaseSync(":memory:");
  db2.exec(schema);
  const auth2 = createAuth({ db: db2, now: () => clock });
  const seed1 = auth2.seedAdminUser();
  check("seed admin creates", seed1.created && seed1.user.role === "admin" && seed1.user.name === "admin");
  check("seeded key verifies", auth2.verifyApiKey(seed1.apiKey).ok);
  const seed2 = auth2.seedAdminUser();
  check("seed admin idempotent", !seed2.created && seed2.apiKey === null);

  // Sessions: issue, verify, revoke, expiry.
  const sess = auth.issueSession(created.user.id);
  check("issue session", sess.ok && sess.token.startsWith("sess_") && sess.expiresAt > clock);
  const vs = auth.verifySession(sess.token);
  check("verify session", vs.ok && vs.user.id === created.user.id);
  check("verify bad token", !auth.verifySession("sess_nope").ok);
  const revoked = auth.revokeSession(sess.token);
  check("revoke session", revoked.ok && revoked.revoked === true);
  check("revoked session dead", auth.verifySession(sess.token).reason === "session-revoked");
  check("revoke unknown token is ok", auth.revokeSession("sess_nope").ok);

  // Expiry with a fake clock.
  const sess2 = auth.issueSession(created.user.id, 1000);
  clock += 999;
  check("session alive before expiry", auth.verifySession(sess2.token).ok);
  clock += 1;
  check("session expired", auth.verifySession(sess2.token).reason === "session-expired");
  check("issue for unknown user", !auth.issueSession("u_nope").ok);

  // CRUD. Phase AP (audit D-05): bob is the only enabled admin here,
  // so demoting, disabling or deleting him must refuse with
  // last-admin — the guard is the intended behavior, not a failure.
  const bob = auth.createUser({ name: "bob", role: "admin" });
  const list = auth.listUsers();
  check("list users", list.length === 2 && list.every((u) => u.apiKey === undefined && u.api_key_hash === undefined));
  const demoteLast = auth.updateUser(bob.user.id, { name: "bobby", role: "user" });
  check("last admin cannot demote self", !demoteLast.ok && demoteLast.reason === "last-admin");
  const disableLast = auth.updateUser(bob.user.id, { enabled: false });
  check("last admin cannot disable self", !disableLast.ok && disableLast.reason === "last-admin");
  const deleteLast = auth.deleteUser(bob.user.id);
  check("last admin cannot be deleted", !deleteLast.ok && deleteLast.reason === "last-admin");
  check("update unknown user", !auth.updateUser("u_nope", { name: "x" }).ok);
  check("update bad role", !auth.updateUser(bob.user.id, { role: "root" }).ok);
  // With a second admin present, bob can be demoted and deleted.
  const carol = auth.createUser({ name: "carol", role: "admin" });
  check("second admin created", carol.ok && carol.user.role === "admin");
  const upd = auth.updateUser(bob.user.id, { name: "bobby", role: "user" });
  check("update user", upd.ok && upd.user.name === "bobby" && upd.user.role === "user");
  const bobSess = auth.issueSession(bob.user.id);
  const del = auth.deleteUser(bob.user.id);
  check("delete user", del.ok && auth.listUsers().length === 2);
  check("delete revokes sessions", auth.verifySession(bobSess.token).reason === "bad-token");
  check("delete unknown user", !auth.deleteUser("u_nope").ok);

  // readAuth / authenticate.
  check("read bearer", auth.readAuth({ authorization: "Bearer abc" }).token === "abc");
  check("read api-key", auth.readAuth({ "x-api-key": "zc_x" }).apiKey === "zc_x");
  check("read none", Object.keys(auth.readAuth({})).length === 0);
  check("bearer wins over api-key", auth.readAuth({ authorization: "Bearer abc", "x-api-key": "zc_x" }).token === "abc");
  const a1 = auth.authenticate({ "x-api-key": created.apiKey });
  check("authenticate by api-key", a1.ok && a1.via === "api-key" && a1.user.id === created.user.id);
  const sess3 = auth.issueSession(created.user.id);
  const a2 = auth.authenticate({ authorization: "Bearer " + sess3.token });
  check("authenticate by session", a2.ok && a2.via === "session");
  check("authenticate bad token", !auth.authenticate({ authorization: "Bearer nope" }).ok);
  check("authenticate nothing", auth.authenticate({}).reason === "no-credentials");

  console.log("AUTH TESTS: " + passed + " passed, " + failed + " failed");
  process.exitCode = failed ? 1 : 0;
}

main();
