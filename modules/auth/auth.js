// Auth (P0 gaps #120-123): users table + api_key -> session.
// Phase AY: human email+password login alongside the API key.
//
// Keys are stored as SHA-256 hashes only, never plaintext. A key is shown
// exactly once, at creation (the boot log on first boot prints the admin
// key once). Sessions are random tokens with an expiry; logout revokes.
// Passwords are stored as scrypt hashes (node:crypto) and compared with
// timingSafeEqual; a password hash never leaves this module. The db is
// injected (a DatabaseSync-like handle), the clock is injected, so tests
// run on an in-memory DB with a fake clock. Node >= 18.
"use strict";

const crypto = require("node:crypto");

const SESSION_TTL_MS_DEFAULT = 24 * 60 * 60 * 1000;

// scrypt parameters (OWASP-recommended interactive-login set). Stored
// in the hash string itself, so a future parameter bump still verifies
// old hashes.
const SCRYPT = Object.freeze({ N: 16384, r: 8, p: 1, keylen: 64, saltBytes: 16 });

function fail(message) {
  throw new Error("auth: " + message);
}

function hashKey(apiKey) {
  return crypto.createHash("sha256").update(String(apiKey), "utf8").digest("hex");
}

function randomToken(prefix, bytes) {
  return prefix + crypto.randomBytes(bytes).toString("hex");
}

function normalizeEmail(email) {
  if (typeof email !== "string") return "";
  return email.trim().toLowerCase();
}

function validEmail(email) {
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) && email.length <= 254;
}

function hashPassword(password) {
  const salt = crypto.randomBytes(SCRYPT.saltBytes);
  const derived = crypto.scryptSync(String(password), salt, SCRYPT.keylen, {
    N: SCRYPT.N, r: SCRYPT.r, p: SCRYPT.p,
  });
  return ["scrypt", SCRYPT.N, SCRYPT.r, SCRYPT.p,
    salt.toString("hex"), derived.toString("hex")].join("$");
}

// Timing-safe verify. A malformed stored hash is simply false — never
// an exception a caller could turn into an oracle.
function verifyPasswordHash(password, stored) {
  if (typeof stored !== "string" || !stored) return false;
  const parts = stored.split("$");
  if (parts.length !== 6 || parts[0] !== "scrypt") return false;
  const N = Number(parts[1]);
  const r = Number(parts[2]);
  const p = Number(parts[3]);
  if (!Number.isInteger(N) || !Number.isInteger(r) || !Number.isInteger(p)) return false;
  if (N < 1024 || N > 1048576 || r < 1 || r > 64 || p < 1 || p > 16) return false;
  let salt;
  let expected;
  try {
    salt = Buffer.from(parts[4], "hex");
    expected = Buffer.from(parts[5], "hex");
  } catch (_) {
    return false;
  }
  if (!salt.length || !expected.length) return false;
  let derived;
  try {
    derived = crypto.scryptSync(String(password), salt, expected.length, { N, r, p });
  } catch (_) {
    return false;
  }
  return derived.length === expected.length && crypto.timingSafeEqual(derived, expected);
}

// One dummy hash, computed once, so an unknown-email login costs the
// same scrypt work as a wrong-password login (no timing oracle for
// which emails exist).
let dummyHash = null;
function burnPasswordWork(password) {
  if (!dummyHash) dummyHash = hashPassword(crypto.randomBytes(16).toString("hex"));
  verifyPasswordHash(password, dummyHash);
}

function publicUser(row) {
  if (!row) return null;
  return {
    id: row.id,
    name: row.name,
    email: row.email ? row.email : null,
    role: row.role,
    enabled: row.enabled === 1,
    passwordSet: !!row.password_hash,
    mustChangePassword: row.must_change_password === 1,
    createdAt: row.created_at,
    lastUsedAt: row.last_used_at,
  };
}

// Phase AY migration: databases created before email/password login
// have no such columns. Add them in place (idempotent); fresh DBs get
// them from lib/foundation/db-schema.sql. The unique index is partial
// so the many key-only users (email '') never collide.
function ensureUserColumns(db) {
  const cols = db.prepare("PRAGMA table_info(users)").all().map((c) => c.name);
  if (!cols.length) return; // users table itself is schema-owned
  if (!cols.includes("email")) {
    db.exec("ALTER TABLE users ADD COLUMN email TEXT NOT NULL DEFAULT ''");
  }
  if (!cols.includes("password_hash")) {
    db.exec("ALTER TABLE users ADD COLUMN password_hash TEXT NOT NULL DEFAULT ''");
  }
  if (!cols.includes("must_change_password")) {
    db.exec("ALTER TABLE users ADD COLUMN must_change_password INTEGER NOT NULL DEFAULT 0");
  }
  db.exec(
    "CREATE UNIQUE INDEX IF NOT EXISTS idx_users_email " +
    "ON users(email) WHERE email <> ''",
  );
}

/**
 * @param {object} opts
 * @param {object} opts.db            DatabaseSync-like handle (prepare/exec)
 * @param {Function} [opts.now]       () -> ms, default Date.now
 * @param {number} [opts.sessionTtlMs] session lifetime, default 24h
 */
function createAuth(opts) {
  const options = opts || {};
  if (!options.db) fail("db handle required");
  const db = options.db;
  const now = typeof options.now === "function" ? options.now : () => Date.now();
  const sessionTtlMs =
    Number.isInteger(options.sessionTtlMs) && options.sessionTtlMs > 0
      ? options.sessionTtlMs
      : SESSION_TTL_MS_DEFAULT;

  ensureUserColumns(db);

  function userByEmail(email) {
    const e = normalizeEmail(email);
    if (!e) return null;
    return db.prepare("SELECT * FROM users WHERE email = ?").get(e) || null;
  }

  function createUser(input) {
    const name = input && typeof input.name === "string" ? input.name.trim() : "";
    if (!name) return { ok: false, reason: "bad-name" };
    const role = input && input.role ? String(input.role) : "user";
    if (role !== "admin" && role !== "user") return { ok: false, reason: "bad-role" };
    const email = normalizeEmail(input && input.email);
    if (email && !validEmail(email)) return { ok: false, reason: "bad-email" };
    if (email && userByEmail(email)) return { ok: false, reason: "email-taken" };
    const password = input && typeof input.password === "string" ? input.password : "";
    if (input && input.password !== undefined && password.length < 6) {
      return { ok: false, reason: "weak-password" };
    }
    const apiKey = randomToken("zc_", 32);
    const id = randomToken("u_", 8);
    const createdAt = now();
    db.prepare(
      "INSERT INTO users (id, name, api_key_hash, role, enabled, created_at, last_used_at, email, password_hash, must_change_password) VALUES (?, ?, ?, ?, 1, ?, 0, ?, ?, ?)"
    ).run(
      id, name, hashKey(apiKey), role, createdAt, email,
      password ? hashPassword(password) : "",
      input && input.mustChangePassword ? 1 : 0,
    );
    const row = db.prepare("SELECT * FROM users WHERE id = ?").get(id);
    return { ok: true, user: publicUser(row), apiKey };
  }

  // First boot: when no user exists at all, create the admin and hand
  // back its key so the boot log can print it once. Idempotent.
  function seedAdminUser() {
    const row = db.prepare("SELECT COUNT(*) AS n FROM users").get();
    if (row && row.n > 0) return { created: false, apiKey: null, user: null };
    const created = createUser({ name: "admin", role: "admin" });
    if (!created.ok) return { created: false, apiKey: null, user: null };
    return { created: true, apiKey: created.apiKey, user: created.user };
  }

  // Phase AY seed rule (operator's words, in substance): the default
  // accounts live in the seed; on every run check first — if the
  // account already exists, do NOT change it; if it does not exist,
  // create it. Identity is the email. A changed password, a changed
  // role, a disabled flag: all survive every later boot untouched.
  // Seeded accounts are flagged must_change_password so boot and the
  // admin panel warn until the operator changes the password.
  // Returns one entry per account: {role, email, created, apiKey}
  // (apiKey only when this call created the account, so first boot
  // can print it once exactly like seedAdminUser did).
  function seedDefaultAccounts(accounts) {
    const out = [];
    for (const account of Array.isArray(accounts) ? accounts : []) {
      const email = normalizeEmail(account && account.email);
      const role = account && account.role === "admin" ? "admin" : "user";
      if (!email || !validEmail(email) || !account.password) {
        out.push({ role, email, created: false, skipped: true, apiKey: null, user: null });
        continue;
      }
      const existing = userByEmail(email);
      if (existing) {
        out.push({ role, email, created: false, apiKey: null, user: publicUser(existing) });
        continue;
      }
      const created = createUser({
        name: account.name || (role === "admin" ? "admin" : "user"),
        role,
        email,
        password: String(account.password),
        mustChangePassword: true,
      });
      if (!created.ok) {
        out.push({ role, email, created: false, skipped: true, reason: created.reason, apiKey: null, user: null });
        continue;
      }
      out.push({ role, email, created: true, apiKey: created.apiKey, user: created.user });
    }
    return out;
  }

  // Accounts still on their seeded password (the boot/panel warning).
  function defaultPasswordAccounts() {
    return db.prepare(
      "SELECT * FROM users WHERE must_change_password = 1 AND enabled = 1 ORDER BY created_at ASC",
    ).all().map(publicUser);
  }

  function verifyApiKey(apiKey) {
    if (typeof apiKey !== "string" || !apiKey) return { ok: false, reason: "bad-key" };
    const row = db
      .prepare("SELECT * FROM users WHERE api_key_hash = ?")
      .get(hashKey(apiKey));
    if (!row) return { ok: false, reason: "bad-key" };
    if (row.enabled !== 1) return { ok: false, reason: "user-disabled" };
    db.prepare("UPDATE users SET last_used_at = ? WHERE id = ?").run(now(), row.id);
    return { ok: true, user: publicUser(row) };
  }

  // Phase AY: email+password login. One generic failure reason for
  // unknown email / no password set / wrong password, and the same
  // scrypt work either way. A disabled account that proves the
  // password is told so (it already proved who it is).
  function verifyPassword(email, password) {
    const row = userByEmail(email);
    if (!row || !row.password_hash) {
      burnPasswordWork(password);
      return { ok: false, reason: "bad-credentials" };
    }
    if (!verifyPasswordHash(password, row.password_hash)) {
      return { ok: false, reason: "bad-credentials" };
    }
    if (row.enabled !== 1) return { ok: false, reason: "user-disabled" };
    db.prepare("UPDATE users SET last_used_at = ? WHERE id = ?").run(now(), row.id);
    return { ok: true, user: publicUser(row) };
  }

  // Set/reset a password (admin reset, or the user changing their
  // own). Clears must_change_password: the seeded password is gone.
  function setPassword(id, password) {
    const row = db.prepare("SELECT * FROM users WHERE id = ?").get(id);
    if (!row) return { ok: false, reason: "unknown-user" };
    if (typeof password !== "string" || password.length < 6) {
      return { ok: false, reason: "weak-password" };
    }
    db.prepare(
      "UPDATE users SET password_hash = ?, must_change_password = 0 WHERE id = ?",
    ).run(hashPassword(password), id);
    const updated = db.prepare("SELECT * FROM users WHERE id = ?").get(id);
    return { ok: true, user: publicUser(updated) };
  }

  function issueSession(userId, ttlMs) {
    const row = db.prepare("SELECT * FROM users WHERE id = ?").get(userId);
    if (!row) return { ok: false, reason: "unknown-user" };
    if (row.enabled !== 1) return { ok: false, reason: "user-disabled" };
    const ttl =
      Number.isInteger(ttlMs) && ttlMs > 0 ? ttlMs : sessionTtlMs;
    const token = randomToken("sess_", 24);
    const createdAt = now();
    db.prepare(
      "INSERT INTO sessions (token, user_id, created_at, expires_at, revoked) VALUES (?, ?, ?, ?, 0)"
    ).run(token, userId, createdAt, createdAt + ttl);
    return { ok: true, token, expiresAt: createdAt + ttl };
  }

  function verifySession(token) {
    if (typeof token !== "string" || !token) return { ok: false, reason: "bad-token" };
    const row = db.prepare("SELECT * FROM sessions WHERE token = ?").get(token);
    if (!row) return { ok: false, reason: "bad-token" };
    if (row.revoked === 1) return { ok: false, reason: "session-revoked" };
    if (row.expires_at <= now()) return { ok: false, reason: "session-expired" };
    const user = db.prepare("SELECT * FROM users WHERE id = ?").get(row.user_id);
    if (!user) return { ok: false, reason: "unknown-user" };
    if (user.enabled !== 1) return { ok: false, reason: "user-disabled" };
    db.prepare("UPDATE users SET last_used_at = ? WHERE id = ?").run(now(), user.id);
    return { ok: true, user: publicUser(user) };
  }

  // Logout: revoke the token. Idempotent — revoking an unknown token is
  // still ok, the token is dead either way.
  function revokeSession(token) {
    if (typeof token !== "string" || !token) return { ok: false, reason: "bad-token" };
    const info = db.prepare("UPDATE sessions SET revoked = 1 WHERE token = ?").run(token);
    return { ok: true, revoked: info.changes > 0 };
  }

  function listUsers() {
    const rows = db
      .prepare("SELECT * FROM users ORDER BY created_at ASC, id ASC")
      .all();
    return rows.map(publicUser);
  }

  // Phase AP (DB-first P0, audit D-05): at least one enabled admin must
  // always remain — deleting or demoting/disabling the last one would
  // lock every admin out with no way back. The guard lives here, next
  // to the mutation, so no route can forget it.
  function countEnabledAdmins() {
    const row = db.prepare(
      "SELECT COUNT(*) AS n FROM users WHERE role = 'admin' AND enabled = 1"
    ).get();
    return row ? row.n : 0;
  }

  function isLastEnabledAdmin(id) {
    const row = db.prepare("SELECT * FROM users WHERE id = ?").get(id);
    if (!row || row.role !== "admin" || row.enabled !== 1) return false;
    return countEnabledAdmins() <= 1;
  }

  function updateUser(id, patch) {
    const row = db.prepare("SELECT * FROM users WHERE id = ?").get(id);
    if (!row) return { ok: false, reason: "unknown-user" };
    const sets = [];
    const values = [];
    if (patch && typeof patch.name === "string" && patch.name.trim()) {
      sets.push("name = ?");
      values.push(patch.name.trim());
    }
    if (patch && patch.email !== undefined) {
      const email = normalizeEmail(patch.email);
      if (email && !validEmail(email)) return { ok: false, reason: "bad-email" };
      if (email && email !== row.email && userByEmail(email)) {
        return { ok: false, reason: "email-taken" };
      }
      sets.push("email = ?");
      values.push(email);
    }
    if (patch && patch.role !== undefined) {
      if (patch.role !== "admin" && patch.role !== "user") {
        return { ok: false, reason: "bad-role" };
      }
      sets.push("role = ?");
      values.push(patch.role);
    }
    if (patch && patch.enabled !== undefined) {
      sets.push("enabled = ?");
      values.push(patch.enabled ? 1 : 0);
    }
    if (sets.length === 0) return { ok: true, user: publicUser(row) };
    // Phase AP (audit D-05): the guard runs AFTER validation, BEFORE
    // the write — a bad role is still 400, never 409.
    const demotes = patch && patch.role !== undefined && patch.role !== "admin";
    const disables = patch && patch.enabled !== undefined && !patch.enabled;
    if ((demotes || disables) && isLastEnabledAdmin(id)) {
      return { ok: false, reason: "last-admin" };
    }
    values.push(id);
    db.prepare("UPDATE users SET " + sets.join(", ") + " WHERE id = ?").run(...values);
    const updated = db.prepare("SELECT * FROM users WHERE id = ?").get(id);
    return { ok: true, user: publicUser(updated) };
  }

  function deleteUser(id) {
    const row = db.prepare("SELECT * FROM users WHERE id = ?").get(id);
    if (!row) return { ok: false, reason: "unknown-user" };
    if (isLastEnabledAdmin(id)) return { ok: false, reason: "last-admin" };
    db.prepare("DELETE FROM sessions WHERE user_id = ?").run(id);
    db.prepare("DELETE FROM users WHERE id = ?").run(id);
    return { ok: true };
  }

  // Read credentials from request headers (Node lowercases header names).
  // A Bearer session token wins over an x-api-key when both are present.
  function readAuth(headers) {
    if (!headers || typeof headers !== "object") return {};
    const authHeader = headers.authorization;
    if (typeof authHeader === "string") {
      const m = /^Bearer\s+(\S+)$/.exec(authHeader.trim());
      if (m) return { token: m[1] };
    }
    const apiKey = headers["x-api-key"];
    if (typeof apiKey === "string" && apiKey) return { apiKey };
    return {};
  }

  function authenticate(headers) {
    const creds = readAuth(headers);
    if (creds.token) {
      const checked = verifySession(creds.token);
      if (!checked.ok) return { ok: false, reason: checked.reason };
      return { ok: true, user: checked.user, via: "session" };
    }
    if (creds.apiKey) {
      const checked = verifyApiKey(creds.apiKey);
      if (!checked.ok) return { ok: false, reason: checked.reason };
      return { ok: true, user: checked.user, via: "api-key" };
    }
    return { ok: false, reason: "no-credentials" };
  }

  return {
    hashKey,
    createUser,
    seedAdminUser,
    seedDefaultAccounts,
    defaultPasswordAccounts,
    verifyApiKey,
    verifyPassword,
    setPassword,
    issueSession,
    verifySession,
    revokeSession,
    listUsers,
    updateUser,
    deleteUser,
    readAuth,
    authenticate,
  };
}

// Phase AY: login rate limiting — failed attempts per key (ip+email)
// inside a sliding window. In-memory by design: a restart clears it,
// which is fine for a loopback-first gateway behind Caddy. Bounds
// come from the env SSOT (LOGIN_RATE_LIMIT_MAX / LOGIN_RATE_WINDOW_MS).
function createLoginLimiter(opts) {
  const o = opts || {};
  const max = Number.isInteger(o.max) && o.max > 0 ? o.max : 10;
  const windowMs = Number.isInteger(o.windowMs) && o.windowMs > 0 ? o.windowMs : 15 * 60 * 1000;
  const now = typeof o.now === "function" ? o.now : () => Date.now();
  const failures = new Map(); // key -> [timestamps]

  function prune(key) {
    const cutoff = now() - windowMs;
    const list = (failures.get(key) || []).filter((t) => t > cutoff);
    if (list.length) failures.set(key, list);
    else failures.delete(key);
    return list;
  }

  return {
    // {allowed, retryAfterSec} — checked BEFORE the password work.
    check(key) {
      const list = prune(String(key || ""));
      if (list.length >= max) {
        const retryAfterSec = Math.max(1, Math.ceil((list[0] + windowMs - now()) / 1000));
        return { allowed: false, retryAfterSec };
      }
      return { allowed: true, retryAfterSec: 0 };
    },
    recordFailure(key) {
      const k = String(key || "");
      const list = prune(k);
      list.push(now());
      failures.set(k, list);
      return list.length;
    },
    recordSuccess(key) {
      failures.delete(String(key || ""));
    },
  };
}

module.exports = {
  SESSION_TTL_MS_DEFAULT,
  hashKey,
  hashPassword,
  verifyPasswordHash,
  normalizeEmail,
  createAuth,
  createLoginLimiter,
};
