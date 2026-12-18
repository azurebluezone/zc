// Working-dir manager — Phase E, step 2.
// One project, one working directory under a single root. The manager owns
// the boundary: a slug becomes a directory, every path stays inside its own
// project directory, and no project reaches another project or the outside.
// It fulfils the contract Phase E step 1 fixed for the web interpreter:
// createProject returns { name, projectId, workingDir }, and the
// interpreter never builds a path itself — it delegates to this manager.
//
// The core does no input/output of its own. Every filesystem call goes
// through the injected seam (option `fs`), a plain object with eight
// methods: mkdir, realpath, lstat, stat, readFile, writeFile, readdir, rm.
// The core file has no require calls, so a static test can prove it only
// talks through the seam. The production seam lives in node-fs-seam.js.
//
// Boundary algorithm (resolvePath): the slug is validated first, then the
// project directory's physical path must be exactly its own slot under the
// root (a project directory is a real directory, never a link). The
// candidate path is then walked upward with realpath until an existing
// ancestor is found — realpath resolves symlinks and ".." physically, so a
// link to the outside (or a link followed by "..") is caught at the
// ancestor, not by string matching. The remainder below that ancestor does
// not exist yet, so it is collapsed lexically against the project floor and
// the result must still sit inside the project directory. Two limits are
// documented, not hidden: the check is at call time (a link planted
// afterwards is a host-level race, the same as any check-then-use design),
// and writeFile additionally refuses a dangling final-component link,
// because realpath cannot see a link whose target does not exist yet.
//
// What lives in a working directory: working files the agent writes through
// resolvePath/writeFile, and the per-project SSOT/syllabus state whose
// formats are defined elsewhere (foundation CONTEXT-BUDGET ledger; the syllabus
// is one append-only file, 16 MB ceiling from the audit). The manager owns
// the boundary, not the contents: it imposes no internal layout and creates
// no manifest file. The head/manifest question for directory transfer
// belongs to Phase I (paths); if a manifest is needed there, it will
// reference these directories, not redefine them.
//
// What exists in zombiebd today (read-only, 2026-11-30): no project
// concept at all — createProject returns zero hits, and
// modules/workspace-adapter.js is only the OpenCode plugin seam
// (<project>/.zombiecoder/), not the web layer. This manager is the
// reference for the missing piece.
"use strict";

const PROJECT_SLUG_RE = /^[a-z0-9][a-z0-9-_]{0,63}$/;
const MAX_PROJECT_NAME = 64;
const MAX_FILE_BYTES = 16 * 1024 * 1024;
const SEAM_METHODS = ["mkdir", "realpath", "lstat", "stat", "readFile", "writeFile", "readdir", "rm"];
const MAX_WALK_STEPS = 64;

class WorkingDirError extends Error {
  constructor(detail) {
    super(detail);
    this.name = "WorkingDirError";
    this.code = "ZC_WORKING_DIR";
  }
}

function fail(message) {
  throw new WorkingDirError(message);
}

function shortError(error) {
  return String((error && error.message) || error).slice(0, 200);
}

function isErrorCode(error, code) {
  return !!error && (error.code === code || shortError(error).includes(code));
}

// Pure path helpers (POSIX only; the server runs on Linux). No path module
// is imported: the core must stay free of host imports.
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

// Collapse "." and ".." in the remainder against the project floor.
// Returns the collapsed parts, or null when a ".." would climb above the
// floor. The remainder's components do not exist yet, so lexical collapse
// is sound here — every existing component was already resolved physically.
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

// Same slug rule as the web interpreter (validateProjectName): lowercase,
// no guessing. Kept in sync by test; a shared validators module would own
// it once one exists.
function validateSlug(raw) {
  const name = String(raw || "")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();
  if (!name) fail("project name is empty");
  if (name.length > MAX_PROJECT_NAME) fail("project name too long");
  if (!PROJECT_SLUG_RE.test(name)) {
    fail("project name must be a slug: lowercase letters, digits, - or _, starting with a letter or digit");
  }
  return name;
}

function createWorkingDirManager(options) {
  const opts = options || {};
  const root = opts.root;
  if (typeof root !== "string" || !root || root[0] !== "/" || root.includes("\0")) {
    fail("root must be an absolute path");
  }
  const rootParts = splitParts(root);
  if (rootParts.includes("..")) fail("root must not contain ..");
  const cleanRoot = joinParts(rootParts);
  const seam = opts.fs;
  if (!seam || typeof seam !== "object") fail("a filesystem seam is required");
  for (const method of SEAM_METHODS) {
    if (typeof seam[method] !== "function") fail("filesystem seam is missing " + method);
  }

  async function realOrNull(path) {
    try {
      return await seam.realpath(path);
    } catch (error) {
      if (isErrorCode(error, "ENOENT")) return null;
      fail("cannot resolve path: " + shortError(error));
    }
  }

  // The project directory must be a real directory in exactly its own slot
  // under the root. Any link — even one pointing inside the root — fails:
  // a link to another project's directory would merge two projects.
  async function projectRealDir(name) {
    const dir = cleanRoot + "/" + name;
    const dirReal = await realOrNull(dir);
    if (!dirReal) fail("unknown project: " + name);
    const rootReal = await realOrNull(cleanRoot);
    if (!rootReal) fail("unknown project: " + name);
    const expected = rootReal === "/" ? "/" + name : rootReal + "/" + name;
    if (dirReal !== expected) fail("project directory is not a real directory in its slot: " + name);
    return dirReal;
  }

  // Walk up from the candidate until realpath succeeds. Returns the deepest
  // existing ancestor's physical path plus the components below it.
  async function resolveExisting(candidate) {
    let cur = candidate;
    const rest = [];
    for (let i = 0; i < MAX_WALK_STEPS; i += 1) {
      try {
        return { real: await seam.realpath(cur), rest };
      } catch (error) {
        if (!isErrorCode(error, "ENOENT")) fail("cannot resolve path: " + shortError(error));
        if (cur === "/") fail("cannot resolve path inside project");
        rest.unshift(baseOf(cur));
        cur = parentOf(cur);
      }
    }
    fail("path too deep to resolve");
  }

  async function resolvePath(slug, rel) {
    const name = validateSlug(slug);
    const relative = typeof rel === "string" ? rel : "";
    if (relative.includes("\0")) fail("path must not contain NUL");
    if (relative.startsWith("/")) fail("path must be relative");
    const projectReal = await projectRealDir(name);
    const candidate = relative ? cleanRoot + "/" + name + "/" + relative : cleanRoot + "/" + name;
    const found = await resolveExisting(candidate);
    const collapsed = collapseParts(splitParts(projectReal), splitParts(found.real), found.rest);
    if (!collapsed) fail("path escapes the project directory");
    const resolved = joinParts(collapsed);
    if (!isInside(projectReal, resolved)) fail("path escapes the project directory");
    return resolved;
  }

  async function createProject(input) {
    const name = validateSlug(input && input.name);
    const dir = cleanRoot + "/" + name;
    let existing = null;
    try {
      existing = await seam.lstat(dir);
    } catch (error) {
      if (!isErrorCode(error, "ENOENT")) fail("cannot check project: " + shortError(error));
    }
    if (existing) fail("project already exists: " + name);
    try {
      await seam.mkdir(dir, { recursive: true });
    } catch (error) {
      fail("cannot create project: " + shortError(error));
    }
    const dirReal = await realOrNull(dir);
    const rootReal = await realOrNull(cleanRoot);
    if (!dirReal || !rootReal) fail("cannot verify project directory: " + name);
    const expected = rootReal === "/" ? "/" + name : rootReal + "/" + name;
    if (dirReal !== expected) fail("project directory escapes the root: " + name);
    return { name, projectId: name, workingDir: dir };
  }

  async function resolveProject(slug) {
    const name = validateSlug(slug);
    await projectRealDir(name);
    return { name, workingDir: cleanRoot + "/" + name };
  }

  async function readFile(slug, rel) {
    const path = await resolvePath(slug, rel);
    try {
      return await seam.readFile(path, "utf8");
    } catch (error) {
      fail("cannot read file: " + shortError(error));
    }
  }

  async function writeFile(slug, rel, content) {
    if (typeof content !== "string") fail("content must be a string");
    const bytes = new TextEncoder().encode(content).length;
    if (bytes > MAX_FILE_BYTES) fail("file too large: max " + MAX_FILE_BYTES + " bytes");
    const path = await resolvePath(slug, rel);
    // A dangling final-component link is invisible to resolvePath (realpath
    // cannot see a target that does not exist yet), and a write through it
    // would create the target outside the project. Refuse it outright.
    let target = null;
    try {
      target = await seam.lstat(path);
    } catch (error) {
      if (!isErrorCode(error, "ENOENT")) fail("cannot check file: " + shortError(error));
    }
    if (target && target.isSymbolicLink && target.isSymbolicLink()) {
      fail("refusing to write through a symlink");
    }
    if (target && target.isDirectory && target.isDirectory()) fail("path is a directory");
    try {
      await seam.mkdir(parentOf(path), { recursive: true });
      await seam.writeFile(path, content, "utf8");
    } catch (error) {
      fail("cannot write file: " + shortError(error));
    }
    return { path, bytes };
  }

  async function listProjects() {
    const rootReal = await realOrNull(cleanRoot);
    if (!rootReal) return [];
    let names;
    try {
      names = await seam.readdir(cleanRoot);
    } catch (error) {
      fail("cannot list projects: " + shortError(error));
    }
    const out = [];
    for (const name of names) {
      if (!PROJECT_SLUG_RE.test(name)) continue;
      let st = null;
      try {
        st = await seam.lstat(cleanRoot + "/" + name);
      } catch (error) {
        continue;
      }
      if (!st) continue;
      if (st.isSymbolicLink && st.isSymbolicLink()) continue;
      if (!st.isDirectory || !st.isDirectory()) continue;
      out.push(name);
    }
    return out.sort();
  }

  async function listFiles(slug, rel) {
    const path = await resolvePath(slug, rel || "");
    let st = null;
    try {
      st = await seam.stat(path);
    } catch (error) {
      fail("cannot list files: " + shortError(error));
    }
    if (!st.isDirectory || !st.isDirectory()) fail("path is not a directory");
    let names;
    try {
      names = await seam.readdir(path);
    } catch (error) {
      fail("cannot list files: " + shortError(error));
    }
    return names.slice().sort();
  }

  async function removeProject(slug) {
    const name = validateSlug(slug);
    const dir = cleanRoot + "/" + name;
    await projectRealDir(name);
    let st = null;
    try {
      st = await seam.lstat(dir);
    } catch (error) {
      fail("unknown project: " + name);
    }
    if (st.isSymbolicLink && st.isSymbolicLink()) {
      fail("refusing to remove a linked project directory");
    }
    if (!st.isDirectory || !st.isDirectory()) fail("project is not a directory");
    try {
      await seam.rm(dir, { recursive: true });
    } catch (error) {
      fail("cannot remove project: " + shortError(error));
    }
    return { name, removed: true };
  }

  return {
    root: cleanRoot,
    createProject,
    resolveProject,
    resolvePath,
    readFile,
    writeFile,
    listProjects,
    listFiles,
    removeProject,
  };
}

module.exports = {
  PROJECT_SLUG_RE,
  MAX_PROJECT_NAME,
  MAX_FILE_BYTES,
  SEAM_METHODS,
  WorkingDirError,
  validateSlug,
  createWorkingDirManager,
};
