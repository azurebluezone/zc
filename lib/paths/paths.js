// Paths — Phase I.
// Two roots, one resolver: the global root (shared data, read-only) and one
// working directory per project (read-write, owned by the Phase E manager).
// A logical path always names its root: "global/<rel>" or
// "project/<slug>/<rel>". A bare relative path is an error, never a guess.
// A path that could match both roots, or matches neither, is an error.
//
// The same file also answers the PLAN-V2 section 11 question — what is a
// directory head/manifest for on UDS? On UDS the receiver is on the same
// machine and the files are already on disk, so the transfer sends ONLY the
// head and the manifest; no file content crosses the socket (measured: zero
// content bytes in local mode). The manifest is what makes the transfer
// verifiable: the receiver re-reads each file from its own disk and checks
// size and hash. Only a remote transfer (where UDS does not apply) sends
// content frames. The real UDS socket transport is not implemented here —
// it is a live-gate item; the transport is an injected seam.
//
// The core does no input/output of its own. Filesystem calls go through the
// injected global seam (realpath, readFile, readdir) and the Phase E
// working-dir manager. Hashing goes through the injected `hash` function
// (production seam: node-hash-seam.js, sha256). The core file has no require
// calls, so a static test can prove it only talks through its seams.
//
// Two limits are documented, not hidden: the global/project overlap check
// runs lexically at construction and physically (realpath) on first use — a
// link planted afterwards is a host-level race, the same as any
// check-then-use design; and the manifest walk treats an entry as a
// directory exactly when the manager's listFiles succeeds on it, a file
// exactly when it fails with "not a directory" — any other failure aborts
// the build.
"use strict";

const TRANSFER_PROTOCOL = "zombiecoder-dir-transfer";
const TRANSFER_VERSION = 1;
const MAX_FILE_BYTES = 16 * 1024 * 1024;
const MAX_PROJECT_NAME = 64;
const MAX_WALK_STEPS = 64;
const GLOBAL_SEAM_METHODS = ["realpath", "readFile", "readdir"];
const MANAGER_METHODS = ["root", "resolvePath", "readFile", "writeFile", "listFiles"];
const HEX_RE = /^[0-9a-f]+$/;

class PathError extends Error {
  constructor(detail) {
    super(detail);
    this.name = "PathError";
    this.code = "ZC_PATHS";
  }
}

class TransferError extends Error {
  constructor(detail) {
    super(detail);
    this.name = "TransferError";
    this.code = "ZC_TRANSFER";
  }
}

function fail(message) {
  throw new PathError(message);
}

function failTransfer(message) {
  throw new TransferError(message);
}

function shortError(error) {
  return String((error && error.message) || error).slice(0, 200);
}

function isErrorCode(error, code) {
  return !!error && (error.code === code || shortError(error).includes(code));
}

// Pure path helpers (POSIX only; the server runs on Linux). No path module
// is imported: the core must stay free of host imports. Same helpers as the
// working-dir manager — a second copy, noted as a puzzle piece; a shared
// path module would own them once one exists.
function splitParts(value) {
  return String(value)
    .split("/")
    .filter((part) => part.length > 0);
}

function joinParts(parts) {
  return "/" + parts.join("/");
}

function parentOf(value) {
  const parts = splitParts(value);
  parts.pop();
  return joinParts(parts);
}

function baseOf(value) {
  const parts = splitParts(value);
  return parts.length ? parts[parts.length - 1] : "";
}

function isInside(dir, value) {
  if (value === dir) return true;
  return value.startsWith(dir === "/" ? "/" : dir + "/");
}

// Collapse "." and ".." in the remainder against a floor. Returns the
// collapsed parts, or null when a ".." would climb above the floor.
function collapseParts(floorParts, anchorParts, restParts) {
  const out = anchorParts.slice();
  for (const part of restParts) {
    if (part === ".") continue;
    if (part === "..") {
      if (out.length <= floorParts.length) return null;
      out.pop();
    } else {
      out.push(part);
    }
  }
  return out;
}

function cleanRootPath(value, label) {
  if (typeof value !== "string" || !value || value[0] !== "/" || value.includes("\0")) {
    fail(label + " must be an absolute path");
  }
  const parts = splitParts(value);
  if (parts.includes("..")) fail(label + " must not contain ..");
  return joinParts(parts);
}

// Light shape check for a project name in a transfer head. This is NOT the
// slug rule — the slug rule lives in the working-dir manager (validateSlug)
// and is enforced wherever a project is created or resolved. The head is
// normally built from a manifest (headFromManifest), whose project came from
// the manager; this check only rejects nonsense in a hand-built head.
function checkProjectShape(project) {
  if (typeof project !== "string" || !project || project.length > MAX_PROJECT_NAME) {
    failTransfer("transfer head needs a project name");
  }
  if (project.includes("/") || project.includes("\0")) {
    failTransfer("transfer head needs a project name");
  }
  return project;
}

function createPathResolver(options) {
  const opts = options || {};
  const globalRoot = cleanRootPath(opts.globalRoot, "global root");
  const globalFs = opts.globalFs;
  if (!globalFs || typeof globalFs !== "object") fail("a global filesystem seam is required");
  for (const method of GLOBAL_SEAM_METHODS) {
    if (typeof globalFs[method] !== "function") fail("global filesystem seam is missing " + method);
  }
  const workingDir = opts.workingDir;
  if (!workingDir || typeof workingDir !== "object") fail("a working-dir manager is required");
  for (const method of MANAGER_METHODS) {
    if (method === "root") {
      if (typeof workingDir.root !== "string") fail("working-dir manager is missing root");
    } else if (typeof workingDir[method] !== "function") {
      fail("working-dir manager is missing " + method);
    }
  }
  const managerRoot = cleanRootPath(workingDir.root, "working-dir root");
  // Lexical overlap check at construction: the two roots must be disjoint,
  // or one logical path could name a file under both roots. The physical
  // check (realpath, catching symlink aliases) runs on first use.
  if (
    globalRoot === managerRoot ||
    isInside(globalRoot, managerRoot) ||
    isInside(managerRoot, globalRoot)
  ) {
    fail("global root and working-dir root overlap");
  }

  const state = {
    globalRoot,
    globalFs,
    workingDir,
    managerRoot,
    globalReal: null,
    checked: false,
  };

  async function ensureRootsDisjoint() {
    if (state.checked) return;
    let globalReal;
    try {
      globalReal = await state.globalFs.realpath(state.globalRoot);
    } catch (error) {
      if (isErrorCode(error, "ENOENT")) fail("global root does not exist: " + state.globalRoot);
      fail("cannot resolve global root: " + shortError(error));
    }
    let managerReal;
    try {
      managerReal = await state.globalFs.realpath(state.managerRoot);
    } catch (error) {
      if (isErrorCode(error, "ENOENT")) fail("working-dir root does not exist: " + state.managerRoot);
      fail("cannot resolve working-dir root: " + shortError(error));
    }
    if (
      globalReal === managerReal ||
      isInside(globalReal, managerReal) ||
      isInside(managerReal, globalReal)
    ) {
      fail("global root and working-dir root overlap");
    }
    state.globalReal = globalReal;
    state.checked = true;
  }

  // Walk up from the candidate until realpath succeeds, then collapse the
  // remainder lexically against the global floor. Same algorithm as the
  // working-dir manager's resolvePath, for the same reason: realpath
  // resolves symlinks and ".." physically, so a link to the outside (or a
  // link followed by "..") is caught at the ancestor, not by string
  // matching.
  async function resolveGlobalPath(rel) {
    const candidate = rel ? state.globalReal + "/" + rel : state.globalReal;
    let cur = candidate;
    const rest = [];
    for (let i = 0; i < MAX_WALK_STEPS; i += 1) {
      try {
        const real = await state.globalFs.realpath(cur);
        const collapsed = collapseParts(splitParts(state.globalReal), splitParts(real), rest);
        if (!collapsed) fail("path escapes the global root");
        const resolved = joinParts(collapsed);
        if (!isInside(state.globalReal, resolved)) fail("path escapes the global root");
        return resolved;
      } catch (error) {
        if (error instanceof PathError) throw error;
        if (!isErrorCode(error, "ENOENT")) fail("cannot resolve path: " + shortError(error));
        if (cur === "/") fail("cannot resolve path inside global root");
        rest.unshift(baseOf(cur));
        cur = parentOf(cur);
      }
    }
    fail("path too deep to resolve");
  }

  // Parse a logical path. The first segment names the root; anything else
  // is an error — a bare relative path never gets a guessed root.
  function parseLogical(logical) {
    if (typeof logical !== "string" || !logical) {
      fail("logical path must be a non-empty string");
    }
    if (logical.includes("\0")) fail("logical path must not contain NUL");
    if (logical.startsWith("/")) fail("logical path must be relative");
    const parts = splitParts(logical);
    if (parts[0] === "global") {
      return { root: "global", project: null, rel: parts.slice(1).join("/") };
    }
    if (parts[0] === "project") {
      if (parts.length < 2) fail("project path needs a slug");
      return { root: "project", project: parts[1], rel: parts.slice(2).join("/") };
    }
    fail("logical path must start with global/ or project/<slug>/");
  }

  async function resolve(logical) {
    const parsed = parseLogical(logical);
    await ensureRootsDisjoint();
    if (parsed.root === "global") {
      const path = await resolveGlobalPath(parsed.rel);
      return { root: "global", project: null, rel: parsed.rel, path };
    }
    const path = await state.workingDir.resolvePath(parsed.project, parsed.rel);
    return { root: "project", project: parsed.project, rel: parsed.rel, path };
  }

  async function readFile(logical) {
    const parsed = parseLogical(logical);
    await ensureRootsDisjoint();
    if (parsed.root === "global") {
      const path = await resolveGlobalPath(parsed.rel);
      try {
        return await state.globalFs.readFile(path, "utf8");
      } catch (error) {
        fail("cannot read file: " + shortError(error));
      }
    }
    return state.workingDir.readFile(parsed.project, parsed.rel);
  }

  async function writeFile(logical, content) {
    const parsed = parseLogical(logical);
    if (parsed.root === "global") fail("global root is read-only");
    await ensureRootsDisjoint();
    return state.workingDir.writeFile(parsed.project, parsed.rel, content);
  }

  async function listFiles(logical) {
    const parsed = parseLogical(logical);
    await ensureRootsDisjoint();
    if (parsed.root === "global") {
      const path = await resolveGlobalPath(parsed.rel);
      let names;
      try {
        names = await state.globalFs.readdir(path);
      } catch (error) {
        fail("cannot list files: " + shortError(error));
      }
      return names.slice().sort();
    }
    return state.workingDir.listFiles(parsed.project, parsed.rel);
  }

  return { resolve, readFile, writeFile, listFiles };
}

// ---- Directory transfer: head + manifest ---------------------------------

function buildTransferHead(input) {
  const inp = input || {};
  const project = checkProjectShape(inp.project);
  if (!Number.isInteger(inp.fileCount) || inp.fileCount < 0) {
    failTransfer("transfer head needs a non-negative integer fileCount");
  }
  if (!Number.isInteger(inp.totalBytes) || inp.totalBytes < 0) {
    failTransfer("transfer head needs a non-negative integer totalBytes");
  }
  return {
    protocol: TRANSFER_PROTOCOL,
    version: TRANSFER_VERSION,
    project,
    fileCount: inp.fileCount,
    totalBytes: inp.totalBytes,
  };
}

// Validate a manifest's shape. Entries must be sorted strictly ascending by
// path and unique — a manifest that is not sorted is a tampered manifest,
// never a reordered one.
function validateManifest(manifest) {
  if (!manifest || typeof manifest !== "object" || Array.isArray(manifest)) {
    failTransfer("manifest must be an object");
  }
  if (manifest.protocol !== TRANSFER_PROTOCOL) failTransfer("manifest has the wrong protocol");
  if (manifest.version !== TRANSFER_VERSION) failTransfer("manifest has an unsupported version");
  checkProjectShape(manifest.project);
  if (!Array.isArray(manifest.files)) failTransfer("manifest files must be an array");
  let prev = null;
  for (const entry of manifest.files) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
      failTransfer("manifest entry must be an object");
    }
    if (
      typeof entry.path !== "string" ||
      !entry.path ||
      entry.path.startsWith("/") ||
      entry.path.includes("\0") ||
      entry.path.split("/").includes("..")
    ) {
      failTransfer("manifest entry has a bad path");
    }
    if (prev !== null && entry.path <= prev) {
      failTransfer("manifest entries must be sorted and unique");
    }
    prev = entry.path;
    if (!Number.isInteger(entry.size) || entry.size < 0) {
      failTransfer("manifest entry needs a non-negative integer size");
    }
    if (typeof entry.hash !== "string" || !entry.hash || !HEX_RE.test(entry.hash)) {
      failTransfer("manifest entry needs a hex hash");
    }
  }
  return manifest;
}

function headFromManifest(manifest) {
  const m = validateManifest(manifest);
  let totalBytes = 0;
  for (const entry of m.files) totalBytes += entry.size;
  return buildTransferHead({ project: m.project, fileCount: m.files.length, totalBytes });
}

function byteLength(content) {
  return new TextEncoder().encode(content).length;
}

async function buildManifest(input) {
  const inp = input || {};
  const workingDir = inp.workingDir;
  if (!workingDir || typeof workingDir !== "object") failTransfer("a working-dir manager is required");
  if (typeof workingDir.listFiles !== "function") failTransfer("working-dir manager is missing listFiles");
  if (typeof workingDir.readFile !== "function") failTransfer("working-dir manager is missing readFile");
  if (typeof inp.hash !== "function") failTransfer("a hash function is required");
  if (typeof inp.project !== "string" || !inp.project) failTransfer("a project name is required");
  const project = inp.project;
  const files = [];

  async function walk(rel) {
    let names;
    try {
      names = await workingDir.listFiles(project, rel);
    } catch (error) {
      failTransfer("cannot list project files: " + shortError(error));
    }
    for (const name of names) {
      const child = rel ? rel + "/" + name : name;
      let isDir = false;
      try {
        await workingDir.listFiles(project, child);
        isDir = true;
      } catch (error) {
        // A file is exactly a path listFiles refuses with "not a
        // directory". Any other failure aborts the build — it is not
        // evidence of a file.
        if (!/not a directory/.test(shortError(error))) throw error;
      }
      if (isDir) {
        await walk(child);
        continue;
      }
      const content = await workingDir.readFile(project, child);
      const size = byteLength(content);
      if (size > MAX_FILE_BYTES) failTransfer("file too large for transfer: " + child);
      files.push({ path: child, size, hash: await inp.hash(content) });
    }
  }

  await walk("");
  files.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  return { protocol: TRANSFER_PROTOCOL, version: TRANSFER_VERSION, project, files };
}

function checkHead(head) {
  if (!head || typeof head !== "object" || Array.isArray(head)) {
    failTransfer("transfer head must be an object");
  }
  if (head.protocol !== TRANSFER_PROTOCOL) failTransfer("transfer head has the wrong protocol");
  if (head.version !== TRANSFER_VERSION) failTransfer("transfer head has an unsupported version");
  checkProjectShape(head.project);
  if (!Number.isInteger(head.fileCount) || head.fileCount < 0) {
    failTransfer("transfer head needs a non-negative integer fileCount");
  }
  if (!Number.isInteger(head.totalBytes) || head.totalBytes < 0) {
    failTransfer("transfer head needs a non-negative integer totalBytes");
  }
  return head;
}

// Verify a received directory against its head and manifest. `received` is
// an array of { path, content } — what arrived over the transport (remote
// mode) or what the receiver re-read from its own disk (local/UDS mode).
// Any mismatch fails closed on the first difference; nothing is partially
// accepted.
async function verifyTransfer(head, manifest, received, hash) {
  if (typeof hash !== "function") failTransfer("a hash function is required");
  const h = checkHead(head);
  const m = validateManifest(manifest);
  if (h.project !== m.project) failTransfer("head and manifest name different projects");
  if (h.fileCount !== m.files.length) failTransfer("head fileCount does not match the manifest");
  let totalBytes = 0;
  for (const entry of m.files) totalBytes += entry.size;
  if (h.totalBytes !== totalBytes) failTransfer("head totalBytes does not match the manifest");
  if (!Array.isArray(received)) failTransfer("received files must be an array");
  const seen = new Map();
  for (const file of received) {
    if (!file || typeof file !== "object" || Array.isArray(file)) {
      failTransfer("received file must be an object");
    }
    if (typeof file.path !== "string" || !file.path) failTransfer("received file needs a path");
    if (typeof file.content !== "string") failTransfer("received file needs string content");
    if (seen.has(file.path)) failTransfer("received file listed twice: " + file.path);
    seen.set(file.path, file.content);
  }
  for (const entry of m.files) {
    if (!seen.has(entry.path)) failTransfer("missing file: " + entry.path);
    const content = seen.get(entry.path);
    if (byteLength(content) !== entry.size) failTransfer("size mismatch: " + entry.path);
    if ((await hash(content)) !== entry.hash) failTransfer("hash mismatch: " + entry.path);
    seen.delete(entry.path);
  }
  if (seen.size > 0) {
    failTransfer("extra file received: " + seen.keys().next().value);
  }
  return { ok: true, project: m.project, fileCount: m.files.length, totalBytes };
}

// Send a project directory over an injected transport. The transport must
// have send(frame); the receiver's transport must have receive() returning
// the next frame or null. Local mode (default, UDS): head + manifest only —
// no file content crosses the socket. Remote mode: head + manifest + one
// content frame per file. The real UDS socket transport is a live-gate
// item, not implemented here.
async function sendDirectory(input) {
  const inp = input || {};
  const workingDir = inp.workingDir;
  if (!workingDir || typeof workingDir !== "object") failTransfer("a working-dir manager is required");
  if (typeof workingDir.readFile !== "function") failTransfer("working-dir manager is missing readFile");
  if (typeof inp.hash !== "function") failTransfer("a hash function is required");
  if (typeof inp.project !== "string" || !inp.project) failTransfer("a project name is required");
  const transport = inp.transport;
  if (!transport || typeof transport.send !== "function") failTransfer("a transport with send is required");
  const mode = inp.mode || "local";
  if (mode !== "local" && mode !== "remote") failTransfer("transfer mode must be local or remote");
  const manifest = await buildManifest({ workingDir, project: inp.project, hash: inp.hash });
  const head = headFromManifest(manifest);
  let frames = 0;
  await transport.send({ type: "head", head });
  frames += 1;
  await transport.send({ type: "manifest", manifest });
  frames += 1;
  let contentBytes = 0;
  if (mode === "remote") {
    for (const entry of manifest.files) {
      const content = await workingDir.readFile(inp.project, entry.path);
      contentBytes += byteLength(content);
      await transport.send({ type: "file", path: entry.path, content });
      frames += 1;
    }
  }
  return { mode, frames, contentBytes, head, manifest };
}

async function receiveDirectory(input) {
  const inp = input || {};
  const workingDir = inp.workingDir;
  if (!workingDir || typeof workingDir !== "object") failTransfer("a working-dir manager is required");
  if (typeof workingDir.readFile !== "function") failTransfer("working-dir manager is missing readFile");
  if (typeof inp.hash !== "function") failTransfer("a hash function is required");
  if (typeof inp.project !== "string" || !inp.project) failTransfer("a project name is required");
  const transport = inp.transport;
  if (!transport || typeof transport.receive !== "function") {
    failTransfer("a transport with receive is required");
  }
  const mode = inp.mode || "local";
  if (mode !== "local" && mode !== "remote") failTransfer("transfer mode must be local or remote");
  const headFrame = await transport.receive();
  if (!headFrame || headFrame.type !== "head") failTransfer("incomplete transfer: head frame missing");
  const manifestFrame = await transport.receive();
  if (!manifestFrame || manifestFrame.type !== "manifest") {
    failTransfer("incomplete transfer: manifest frame missing");
  }
  const head = headFrame.head;
  const manifest = manifestFrame.manifest;
  if (!head || head.project !== inp.project) failTransfer("transfer names a different project");
  let frames = 2;
  let received = [];
  if (mode === "local") {
    const extra = await transport.receive();
    if (extra !== null) failTransfer("content frames are not allowed on a local transfer");
    frames += 0;
    const m = validateManifest(manifest);
    for (const entry of m.files) {
      received.push({ path: entry.path, content: await workingDir.readFile(inp.project, entry.path) });
    }
  } else {
    for (;;) {
      const frame = await transport.receive();
      if (frame === null) break;
      frames += 1;
      if (!frame || frame.type !== "file") failTransfer("unexpected frame in remote transfer");
      received.push({ path: frame.path, content: frame.content });
    }
  }
  const result = await verifyTransfer(head, manifest, received, inp.hash);
  return { ...result, mode, frames };
}

module.exports = {
  TRANSFER_PROTOCOL,
  TRANSFER_VERSION,
  MAX_FILE_BYTES,
  PathError,
  TransferError,
  createPathResolver,
  buildTransferHead,
  headFromManifest,
  buildManifest,
  verifyTransfer,
  sendDirectory,
  receiveDirectory,
};
