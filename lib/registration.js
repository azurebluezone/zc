"use strict";

/**
 * lib/registration.js - self-registration with admin approval (Phase AW).
 *
 * There was no self-registration: users were created only by an admin
 * (POST /api/admin/users). This module adds the public request side
 * and the admin decision side, with the approval gate in between:
 *
 *   POST /api/auth/register                    (public, rate-limited)
 *   GET  /api/admin/registrations              (admin)
 *   POST /api/admin/registrations/:id/approve  (admin)
 *   POST /api/admin/registrations/:id/reject   (admin)
 *
 * A registration is PENDING until an admin approves it. Approval
 * creates a real user (role always 'user' — a registration can
 * never create an admin) through the Phase M createUser, and the
 * API key is returned exactly once, like every other user creation.
 * The registrations table itself never holds a key. Rejection only
 * flips the status. Both decisions are final: a decided row answers
 * 409, never a second key.
 *
 * Rate limits (one source of truth, in this module): 5 requests
 * per IP per hour, 3 per contact per day, and one pending request
 * per contact at a time (a second one is 409 registration-pending).
 * Attempts are logged without the contact value in the log line —
 * the DB row holds it for the admin's decision.
 */

const crypto = require("node:crypto");

const MAX_PER_IP_HOUR = 5;
const MAX_PER_CONTACT_DAY = 3;

const DDL = `CREATE TABLE IF NOT EXISTS registrations (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL DEFAULT '',
  contact TEXT NOT NULL DEFAULT '',
  ip TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'pending',
  created_at INTEGER DEFAULT 0,
  decided_at INTEGER DEFAULT 0,
  decided_by TEXT NOT NULL DEFAULT '',
  user_id TEXT NOT NULL DEFAULT ''
)`;

function ensureTables(db) {
  db.exec(DDL);
}

function regId() {
  return "reg_" + crypto.randomBytes(8).toString("hex");
}

function publicRegistration(row) {
  if (!row) return null;
  return {
    id: row.id,
    name: row.name,
    contact: row.contact,
    status: row.status,
    createdAt: row.created_at,
    decidedAt: row.decided_at,
    decidedBy: row.decided_by,
    userId: row.user_id,
  };
}

function register(db, input) {
  const name = input && typeof input.name === "string" ? input.name.trim() : "";
  const contact = input && typeof input.contact === "string" ? input.contact.trim() : "";
  const ip = input && typeof input.ip === "string" ? input.ip.slice(0, 64) : "";
  if (!name || name.length > 100) return { ok: false, reason: "bad-name" };
  if (!contact || contact.length > 200) return { ok: false, reason: "bad-contact" };
  const now = Date.now();
  const hourAgo = now - 60 * 60 * 1000;
  const dayAgo = now - 24 * 60 * 60 * 1000;
  const pending = db.prepare(
    "SELECT id FROM registrations WHERE contact = ? AND status = 'pending'",
  ).get(contact);
  if (pending) return { ok: false, reason: "registration-pending" };
  if (ip) {
    const byIp = db.prepare(
      "SELECT COUNT(*) AS n FROM registrations WHERE ip = ? AND created_at > ?",
    ).get(ip, hourAgo);
    if (byIp && byIp.n >= MAX_PER_IP_HOUR) return { ok: false, reason: "registration-rate-limited" };
  }
  const byContact = db.prepare(
    "SELECT COUNT(*) AS n FROM registrations WHERE contact = ? AND created_at > ?",
  ).get(contact, dayAgo);
  if (byContact && byContact.n >= MAX_PER_CONTACT_DAY) return { ok: false, reason: "registration-rate-limited" };
  const id = regId();
  db.prepare(
    "INSERT INTO registrations (id, name, contact, ip, status, created_at, decided_at, decided_by, user_id) VALUES (?, ?, ?, ?, 'pending', ?, 0, '', '')",
  ).run(id, name, contact, ip, now);
  return { ok: true, registration: publicRegistration({ id, name, contact, status: "pending", created_at: now, decided_at: 0, decided_by: "", user_id: "" }) };
}

function listRegistrations(db) {
  const rows = db.prepare(
    "SELECT * FROM registrations ORDER BY CASE status WHEN 'pending' THEN 0 ELSE 1 END, created_at DESC, id ASC",
  ).all();
  return rows.map(publicRegistration);
}

function approve(db, id, opts) {
  const row = db.prepare("SELECT * FROM registrations WHERE id = ?").get(id);
  if (!row) return { ok: false, reason: "unknown-registration" };
  if (row.status !== "pending") return { ok: false, reason: "registration-decided" };
  const created = opts.createUser({ name: row.name, role: "user" });
  if (!created.ok) return { ok: false, reason: created.reason || "user-create-failed" };
  db.prepare(
    "UPDATE registrations SET status = 'approved', decided_at = ?, decided_by = ?, user_id = ? WHERE id = ?",
  ).run(Date.now(), String((opts && opts.adminId) || ""), created.user.id, id);
  return { ok: true, user: created.user, apiKey: created.apiKey };
}

function reject(db, id, adminId) {
  const row = db.prepare("SELECT * FROM registrations WHERE id = ?").get(id);
  if (!row) return { ok: false, reason: "unknown-registration" };
  if (row.status !== "pending") return { ok: false, reason: "registration-decided" };
  db.prepare(
    "UPDATE registrations SET status = 'rejected', decided_at = ?, decided_by = ? WHERE id = ?",
  ).run(Date.now(), String(adminId || ""), id);
  return { ok: true };
}

function isRoutingRoute(url, method) {
  if (url === "/api/auth/register" && method === "POST") return true;
  if (url === "/api/admin/registrations" && method === "GET") return true;
  if (url.startsWith("/api/admin/registrations/") && method === "POST") {
    const rest = url.slice("/api/admin/registrations/".length);
    const parts = rest.split("/");
    if (parts.length === 2 && parts[0] !== "" && (parts[1] === "approve" || parts[1] === "reject")) return true;
  }
  return false;
}

async function readJson(ctx, req, res) {
  const body = await ctx.readBody(req);
  try {
    return { ok: true, value: JSON.parse(body) };
  } catch (_) {
    ctx.jsonResponse(res, 400, { error: "Invalid JSON" });
    return { ok: false };
  }
}

function clientIp(req) {
  try {
    const s = req && req.socket;
    return (s && s.remoteAddress) || "";
  } catch (_) {
    return "";
  }
}

async function handle(ctx, req, res, url, method) {
  if (!isRoutingRoute(url, method)) return false;
  const db = ctx.db;
  if (!db) {
    ctx.jsonResponse(res, 503, { error: "sqlite unavailable" });
    return true;
  }
  ensureTables(db);

  // ─── Public: file a registration request ────────────────────
  if (url === "/api/auth/register" && method === "POST") {
    const parsed = await readJson(ctx, req, res);
    if (!parsed.ok) return true;
    const r = register(db, { name: parsed.value && parsed.value.name, contact: parsed.value && parsed.value.contact, ip: clientIp(req) });
    if (!r.ok) {
      const status = r.reason === "registration-rate-limited" ? 429 : r.reason === "registration-pending" ? 409 : 400;
      ctx.jsonResponse(res, status, { error: r.reason });
      return true;
    }
    ctx.log("INFO", "AUTH_REGISTER", { registration: r.registration.id });
    ctx.jsonResponse(res, 201, { ok: true, registration: r.registration });
    return true;
  }

  // ─── Admin: list / approve / reject ─────────────────────────
  if (!ctx.adminAuthorized(req)) {
    ctx.jsonResponse(res, 403, { error: "forbidden", reason: "admin-role-required" });
    return true;
  }
  if (url === "/api/admin/registrations" && method === "GET") {
    ctx.jsonResponse(res, 200, { ok: true, registrations: listRegistrations(db) });
    return true;
  }
  const rest = url.slice("/api/admin/registrations/".length);
  const id = decodeURIComponent(rest.replace(/\/(approve|reject)$/, ""));
  const adminId = ctx.adminId ? ctx.adminId(req) : "";
  if (rest.endsWith("/approve")) {
    const r = approve(db, id, { createUser: ctx.createUser, adminId });
    if (!r.ok) {
      ctx.jsonResponse(res, r.reason === "registration-decided" ? 409 : r.reason === "unknown-registration" ? 404 : 400, { error: r.reason });
      return true;
    }
    ctx.log("INFO", "AUTH_REGISTER_APPROVE", { registration: id, user: r.user.id });
    ctx.jsonResponse(res, 200, { ok: true, user: r.user, apiKey: r.apiKey });
    return true;
  }
  if (rest.endsWith("/reject")) {
    const r = reject(db, id, adminId);
    if (!r.ok) {
      ctx.jsonResponse(res, r.reason === "registration-decided" ? 409 : 404, { error: r.reason });
      return true;
    }
    ctx.log("INFO", "AUTH_REGISTER_REJECT", { registration: id });
    ctx.jsonResponse(res, 200, { ok: true, id, status: "rejected" });
    return true;
  }
  return false;
}

module.exports = {
  ensureTables,
  register,
  listRegistrations,
  approve,
  reject,
  isRoutingRoute,
  handle,
  MAX_PER_IP_HOUR,
  MAX_PER_CONTACT_DAY,
};
