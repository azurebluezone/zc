"use strict";

/**
 * lib/net.js — one loopback definition for every caller.
 *
 * The copies had drifted:
 *   lib/env.js       new Set(["localhost", "::1", "localhost"])
 *   an older copy    checked only "localhost", never 127.0.0.1
 * Both missed 127.0.0.1, so an upstream on http://127.0.0.1:5050 — the
 * gateway that calls a local provider — could be probed and proxied
 * into a loop.
 *
 * URL.hostname keeps the brackets on IPv6 ([::1]); both spellings are listed
 * so a configured URL and a bind address resolve to the same answer.
 */

const LOOPBACK_HOSTS = new Set([
  "localhost",
  "127.0.0.1",
  "::1",
  "[::1]",
  "0:0:0:0:0:0:0:1",
]);

function normalizeHost(host) {
  return String(host == null ? "" : host)
    .trim()
    .toLowerCase()
    .replace(/\.$/, "");
}

function isLoopbackHost(host) {
  const normalized = normalizeHost(host);
  // The whole 127/8 block is loopback, not only 127.0.0.1. The rule lives
  // here so callers never grow a private copy of this regex again.
  return (
    LOOPBACK_HOSTS.has(normalized) || /^127(?:\.\d{1,3}){3}$/.test(normalized)
  );
}

module.exports = {
  LOOPBACK_HOSTS,
  normalizeHost,
  isLoopbackHost,
};
