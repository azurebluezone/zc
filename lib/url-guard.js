"use strict";

// SSRF guard for remote URLs (MCP servers, git downloads).
// One implementation, imported by every caller that fetches a remote URL.
const dns = require("node:dns");

const DNS_LOOKUP_TIMEOUT_MS = 3000;

function scrubRemoteUrl(url) {
  const raw = String(url || "");
  try {
    const parsed = new URL(raw);
    if (parsed.username || parsed.password) {
      parsed.username = "";
      parsed.password = "";
      return parsed.toString();
    }
  } catch (_) {
    // Not a parseable URL: nothing to strip reliably, return as-is.
  }
  return raw;
}

function isPrivateIp(host) {
  const raw = String(host || "").trim();
  const bare = raw.startsWith("[") && raw.endsWith("]") ? raw.slice(1, -1) : raw;
  const v4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(bare);
  if (v4) {
    const o = v4.slice(1).map(Number);
    if (o.some((n) => n > 255)) return false;
    if (o[0] === 10) return true;
    if (o[0] === 172 && o[1] >= 16 && o[1] <= 31) return true;
    if (o[0] === 192 && o[1] === 168) return true;
    if (o[0] === 127 || o[0] === 0) return true;
    if (o[0] === 169 && o[1] === 254) return true;
    return false;
  }
  const h = bare.split("%")[0].toLowerCase();
  if (h === "::1" || h === "::") return true;
  if (h.startsWith("fe8") || h.startsWith("fe9") || h.startsWith("fea") || h.startsWith("feb")) return true;
  if (h.startsWith("fc") || h.startsWith("fd")) return true;
  const mapped = /^::ffff:(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(h);
  if (mapped) return isPrivateIp(mapped.slice(1).join("."));
  return false;
}

function isLiteralIp(host) {
  const raw = String(host || "").trim();
  const bare = raw.startsWith("[") && raw.endsWith("]") ? raw.slice(1, -1) : raw;
  if (/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.test(bare)) {
    return bare.split(".").every((n) => Number(n) <= 255);
  }
  return bare.includes(":");
}

async function validateRemoteUrl(rawUrl, opts) {
  const o = opts || {};
  const allowPrivate = o.allowPrivate === true;
  const lookup = typeof o.dnsLookup === "function" ? o.dnsLookup : dns.promises.lookup;
  let parsed;
  try {
    parsed = new URL(String(rawUrl || "").trim());
  } catch (_) {
    return { ok: false, error: "invalid-url" };
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return { ok: false, error: "invalid-url-scheme" };
  }
  if (!parsed.hostname) return { ok: false, error: "invalid-url" };
  if (parsed.username || parsed.password) return { ok: false, error: "invalid-url" };
  const host = parsed.hostname.toLowerCase();
  if (!allowPrivate && host === "localhost") return { ok: false, error: "private-url-rejected" };
  if (!allowPrivate && isPrivateIp(host)) return { ok: false, error: "private-url-rejected" };
  if (!allowPrivate && !isLiteralIp(host)) {
    let addresses;
    try {
      addresses = await Promise.race([
        lookup(host, { all: true }),
        new Promise((_, reject) => setTimeout(() => reject(new Error("dns timeout")), DNS_LOOKUP_TIMEOUT_MS)),
      ]);
    } catch (_) {
      return { ok: false, error: "unresolvable-host" };
    }
    if (!Array.isArray(addresses) || addresses.length === 0) {
      return { ok: false, error: "unresolvable-host" };
    }
    const anyPublic = addresses.some((a) => a && a.address && !isPrivateIp(String(a.address)));
    if (!anyPublic) return { ok: false, error: "private-url-rejected" };
  }
  return { ok: true, url: parsed.href };
}

module.exports = {
  scrubRemoteUrl,
  isPrivateIp,
  isLiteralIp,
  validateRemoteUrl,
};
