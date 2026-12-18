// Phase AA: git runtime download (P2 gap #45, the other half of #7).
//
// The old code had downloadFromGit(url) — Promise-based, silent null on
// a bad URL or any error — plus loadSkills()/loadInstructions() which
// split the downloaded text on "^### " markers into SKILLS_DIR/*.md and
// wrote the instructions text to SKILLS_DIR/_instructions.md. The old
// code downloaded at boot, so a dead remote could break startup.
//
// This module keeps the shapes and drops the two bad habits:
//   - every failure is an honest {ok:false, reason} (never a silent
//     null): bad URL, bad scheme, non-200 status, timeout, network
//     error, oversize body, too many redirects, redirect to a refused
//     URL. A download that fails writes nothing.
//   - nothing downloads at boot. Sync is admin-triggered only
//     (POST /api/admin/git-sync); the factory only reads the env URLs.
// The SSRF guard is NOT duplicated here: validateRemoteUrl from
// external-mcp/ is reused (one function, one place) and re-run on
// every redirect hop. Caps come from the env SSOT (lib/env.js
// DEFAULTS: GIT_DOWNLOAD_MAX_BYTES, GIT_DOWNLOAD_TIMEOUT_MS) through
// lib/size-budget.js; no numeric literal lives here for them.
// No git CLI, no child_process — plain HTTPS GET, zero-dependency.
//
// GIT_PERSONAS_URL is accepted and downloaded, but no personas-remote
// format is invented: the old code defines none, so a successful
// download ends in {ok:false, reason:"personas-remote-unsupported"}
// and writes nothing (recorded UNVERIFIED in the phase doc).
"use strict";

const fs = require("fs");
const http = require("http");
const https = require("https");
const path = require("path");
const { limit: sizeLimit } = require("../../lib/size-budget");
const { validateRemoteUrl } = require("../../external-mcp/external-mcp");

const MAX_REDIRECTS = 3;
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const SKILL_NAME_RE = /[^a-zA-Z0-9_-]/g;
const MAX_SKILL_NAME = 40;
const INSTRUCTIONS_FILE = "_instructions.md";
const KINDS = ["skills", "instructions", "personas"];

function readPositiveInt(raw, fallback) {
  const n = Number(raw);
  if (Number.isFinite(n) && Number.isInteger(n) && n > 0) return n;
  return fallback;
}

// One HTTPS(S) GET. Resolves {ok:true, data, bytes} or
// {ok:false, reason, status?} — never throws, never hangs past the
// per-request timeout. A redirect is reported, not followed here;
// the caller re-validates the target first.
function fetchOnce(url, caps) {
  return new Promise((resolve) => {
    let parsed;
    try {
      parsed = new URL(url);
    } catch (_) {
      resolve({ ok: false, reason: "invalid-url" });
      return;
    }
    const lib = parsed.protocol === "https:" ? https : http;
    let done = false;
    const finish = (out) => {
      if (done) return;
      done = true;
      resolve(out);
    };
    let req;
    try {
      req = lib.get(parsed, (res) => {
        if (REDIRECT_STATUSES.has(res.statusCode) && res.headers.location) {
          res.resume();
          finish({ ok: true, redirect: res.headers.location });
          return;
        }
        if (res.statusCode !== 200) {
          res.resume();
          finish({ ok: false, reason: "http-error", status: res.statusCode });
          return;
        }
        const chunks = [];
        let bytes = 0;
        res.on("data", (chunk) => {
          if (done) return;
          bytes += chunk.length;
          if (bytes > caps.maxBytes) {
            req.destroy();
            finish({ ok: false, reason: "oversize", limit: caps.maxBytes });
            return;
          }
          chunks.push(chunk);
        });
        res.on("end", () => {
          if (done) return;
          finish({ ok: true, data: Buffer.concat(chunks).toString("utf8"), bytes });
        });
        res.on("error", () => finish({ ok: false, reason: "network-error" }));
      });
    } catch (_) {
      finish({ ok: false, reason: "network-error" });
      return;
    }
    req.setTimeout(caps.timeoutMs, () => {
      req.destroy();
      finish({ ok: false, reason: "timeout" });
    });
    req.on("error", () => finish({ ok: false, reason: "network-error" }));
  });
}

// Old rule, kept: anything outside [A-Za-z0-9_-] becomes "_", at most
// 40 characters. An empty result means "no file for this block".
function sanitizeSkillName(name) {
  return String(name || "").trim().replace(SKILL_NAME_RE, "_").slice(0, MAX_SKILL_NAME);
}

// Split downloaded text on lines starting with "### ". The preamble
// before the first marker has no heading, so it is dropped. Each block
// keeps its marker ("### " + piece) — the old file shape.
function splitSkillBlocks(text) {
  const parts = String(text || "").split(/^### /m);
  const out = [];
  for (let i = 1; i < parts.length; i++) {
    const piece = parts[i];
    const nl = piece.indexOf("\n");
    const heading = (nl === -1 ? piece : piece.slice(0, nl)).trim();
    const name = sanitizeSkillName(heading);
    if (!name) continue;
    out.push({ name, content: "### " + piece });
  }
  return out;
}

function createGitRuntime(opts) {
  const o = opts || {};
  if (!o.skillsDir || typeof o.skillsDir !== "string") {
    throw new Error("createGitRuntime needs a skillsDir");
  }
  const skillsDir = o.skillsDir;
  const maxBytes = readPositiveInt(o.maxBytes, sizeLimit("GIT_DOWNLOAD_MAX_BYTES"));
  const timeoutMs = readPositiveInt(o.timeoutMs, sizeLimit("GIT_DOWNLOAD_TIMEOUT_MS"));
  // allowPrivate exists for tests and local development only — it skips
  // the private checks, never the scheme check (same rule as
  // validateRemoteUrl). Production keeps the default false.
  const allowPrivate =
    o.allowPrivate === true || process.env.GIT_ALLOW_PRIVATE_URLS === "1";
  const validator =
    typeof o.validateRemoteUrl === "function" ? o.validateRemoteUrl : validateRemoteUrl;
  const dnsLookup = o.dnsLookup;
  // URLs are read once, at creation (boot). An env edit needs a
  // restart, like every other env value.
  const urls = {
    personas:
      typeof o.personasUrl === "string" ? o.personasUrl : process.env.GIT_PERSONAS_URL || "",
    skills:
      typeof o.skillsUrl === "string" ? o.skillsUrl : process.env.GIT_SKILLS_URL || "",
    instructions:
      typeof o.instructionsUrl === "string"
        ? o.instructionsUrl
        : process.env.GIT_INSTRUCTIONS_URL || "",
  };

  function caps(callOpts) {
    const c = callOpts || {};
    return {
      maxBytes: readPositiveInt(c.maxBytes, maxBytes),
      timeoutMs: readPositiveInt(c.timeoutMs, timeoutMs),
    };
  }

  // Download one URL. Success is {ok:true, data, bytes, url} with the
  // final URL after redirects; failure is {ok:false, reason} (a reason
  // from validateRemoteUrl is passed through unchanged). At most
  // MAX_REDIRECTS hops, each re-validated before it is fetched.
  async function downloadFromGit(rawUrl, callOpts) {
    const o2 = callOpts || {};
    const check =
      typeof o2.validateRemoteUrl === "function" ? o2.validateRemoteUrl : validator;
    const allow = o2.allowPrivate === true ? true : allowPrivate;
    const lookup = o2.dnsLookup !== undefined ? o2.dnsLookup : dnsLookup;
    const cap = caps(callOpts);
    let current = String(rawUrl || "").trim();
    let redirects = 0;
    for (;;) {
      const checked = await check(current, { allowPrivate: allow, dnsLookup: lookup });
      if (!checked.ok) return { ok: false, reason: checked.error };
      const res = await fetchOnce(checked.url, cap);
      if (!res.ok) return res;
      if (res.redirect) {
        if (redirects >= MAX_REDIRECTS) return { ok: false, reason: "too-many-redirects" };
        let next;
        try {
          next = new URL(res.redirect, checked.url).href;
        } catch (_) {
          return { ok: false, reason: "invalid-redirect" };
        }
        redirects += 1;
        current = next;
        continue;
      }
      return { ok: true, data: res.data, bytes: res.bytes, url: checked.url };
    }
  }

  function writeFileAtomic(fileName, content) {
    const file = path.join(skillsDir, fileName);
    const tmp = file + ".tmp-" + process.pid;
    fs.mkdirSync(skillsDir, { recursive: true });
    fs.writeFileSync(tmp, content, "utf8");
    fs.renameSync(tmp, file);
  }

  function downloadPart(kind, urlOverride) {
    const url = urlOverride !== undefined ? urlOverride : urls[kind];
    if (!String(url || "").trim()) return Promise.resolve({ ok: false, reason: "no-url-configured" });
    return downloadFromGit(url, {});
  }

  // Apply an already-downloaded body. Skills: one file per "### "
  // block, sanitized name, atomic write each. Instructions: the whole
  // body to _instructions.md, atomic. Personas: no format exists, so
  // nothing is written. A write failure reports write-failed with the
  // files already written (each file itself is atomic).
  function applyPart(kind, data, bytes) {
    const written = [];
    try {
      if (kind === "skills") {
        for (const block of splitSkillBlocks(data)) {
          writeFileAtomic(block.name + ".md", block.content);
          written.push(block.name + ".md");
        }
      } else if (kind === "instructions") {
        writeFileAtomic(INSTRUCTIONS_FILE, data);
        written.push(INSTRUCTIONS_FILE);
      } else if (kind === "personas") {
        return { ok: false, reason: "personas-remote-unsupported", bytes };
      } else {
        return { ok: false, reason: "unknown-kind" };
      }
    } catch (_) {
      return { ok: false, reason: "write-failed", files: written };
    }
    return { ok: true, files: written, bytes };
  }

  async function syncKind(kind, urlOverride) {
    const dl = await downloadPart(kind, urlOverride);
    if (!dl.ok) return dl;
    return applyPart(kind, dl.data, dl.bytes);
  }

  function syncSkills(urlOverride) {
    return syncKind("skills", urlOverride);
  }

  function syncInstructions(urlOverride) {
    return syncKind("instructions", urlOverride);
  }

  function syncPersonas(urlOverride) {
    return syncKind("personas", urlOverride);
  }

  // Sync the requested kinds. Downloads ALL of them first — a failed
  // download writes nothing at all — then applies them. Overall ok is
  // true only when every requested kind applied.
  async function sync(selection) {
    const sel = selection || {};
    const wanted = KINDS.filter((k) => sel[k] === true);
    if (!wanted.length) return { ok: false, reason: "nothing-selected" };
    const downloads = {};
    for (const kind of wanted) {
      downloads[kind] = await downloadPart(kind);
    }
    const results = {};
    let allOk = true;
    for (const kind of wanted) {
      if (!downloads[kind].ok) {
        results[kind] = downloads[kind];
        allOk = false;
      }
    }
    if (!allOk) return { ok: false, results };
    for (const kind of wanted) {
      results[kind] = applyPart(kind, downloads[kind].data, downloads[kind].bytes);
      if (!results[kind].ok) allOk = false;
    }
    return { ok: allOk, results };
  }

  return {
    downloadFromGit,
    syncSkills,
    syncInstructions,
    syncPersonas,
    sync,
    sanitizeSkillName,
    splitSkillBlocks,
    skillsDir,
    maxBytes,
    timeoutMs,
  };
}

module.exports = {
  createGitRuntime,
  sanitizeSkillName,
  splitSkillBlocks,
  MAX_REDIRECTS,
  INSTRUCTIONS_FILE,
};
