// Phase E tests: working-dir manager — boundary, slugs, symlink escape.
// Static boundary proof (no host imports in the core; all I/O goes through
// the injected seam) + function tests on a real temp root + a fake
// in-memory seam proving the core runs against any seam + UX tests wiring
// the real web interpreter to the manager as its createProject delegate.
// The symlink-escape cases close the item Phase C left UNVERIFIED.
"use strict";
const assert = require("node:assert/strict");
const fs = require("node:fs");
const fsp = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const wd = require("./working-dir.js");
const interp = require("./web-interpreter.js");
const { createNodeFsSeam } = require("./node-fs-seam.js");

const SRC = fs.readFileSync(path.join(__dirname, "working-dir.js"), "utf8");

let pass = 0;
function ok(cond, label) {
  assert.ok(cond, label);
  pass += 1;
  console.log("  PASS " + label);
}

function isWorkingDirError(error) {
  return error && error.code === "ZC_WORKING_DIR";
}

// Minimal in-memory seam: proves the core works against any seam, not just
// the node adapter. Paths are absolute; links resolve through realpath.
function createFakeSeam() {
  const entries = new Map();
  entries.set("/", { kind: "dir" });
  function lookup(p) {
    return entries.get(p);
  }
  function parentOf(p) {
    const i = p.lastIndexOf("/");
    return i <= 0 ? "/" : p.slice(0, i);
  }
  function baseOf(p) {
    return p.slice(p.lastIndexOf("/") + 1);
  }
  function enoent(p) {
    const e = new Error("ENOENT: no such file or directory, " + p);
    e.code = "ENOENT";
    return e;
  }
  function stats(entry) {
    return {
      isDirectory: () => entry.kind === "dir",
      isSymbolicLink: () => entry.kind === "link",
      isFile: () => entry.kind === "file",
    };
  }
  async function realpath(p) {
    let cur = p;
    for (let i = 0; i < 16; i += 1) {
      const parts = cur.split("/").filter(Boolean);
      let at = "";
      let resolved = "/";
      let relinked = false;
      for (const part of parts) {
        at = at === "/" ? "/" + part : at + "/" + part;
        const entry = lookup(at);
        if (!entry) throw enoent(p);
        if (entry.kind === "link") {
          const rest = parts.slice(parts.indexOf(part) + 1);
          cur = entry.target + (rest.length ? "/" + rest.join("/") : "");
          relinked = true;
          break;
        }
        resolved = at;
      }
      if (!relinked) return resolved === "" ? "/" : resolved;
    }
    const e = new Error("ELOOP: too many symbolic links");
    e.code = "ELOOP";
    throw e;
  }
  return {
    entries,
    mkdir: async (p) => {
      const parts = p.split("/").filter(Boolean);
      let at = "";
      for (const part of parts) {
        at = at === "/" ? "/" + part : at + "/" + part;
        if (!lookup(at)) entries.set(at, { kind: "dir" });
        else if (lookup(at).kind !== "dir") throw enoent(p);
      }
    },
    realpath,
    lstat: async (p) => {
      const entry = lookup(p);
      if (!entry) throw enoent(p);
      return stats(entry);
    },
    stat: async (p) => {
      const real = await realpath(p);
      const entry = lookup(real);
      if (!entry) throw enoent(p);
      return stats(entry);
    },
    readFile: async (p) => {
      const entry = lookup(p);
      if (!entry || entry.kind !== "file") throw enoent(p);
      return entry.content;
    },
    writeFile: async (p, data) => {
      const parent = parentOf(p);
      const parentEntry = lookup(parent);
      if (!parentEntry || parentEntry.kind !== "dir") throw enoent(p);
      entries.set(p, { kind: "file", content: data });
    },
    readdir: async (p) => {
      const entry = lookup(p);
      if (!entry || entry.kind !== "dir") throw enoent(p);
      const names = [];
      for (const key of entries.keys()) {
        if (parentOf(key) === p && baseOf(key)) names.push(baseOf(key));
      }
      return names.sort();
    },
    rm: async (p) => {
      for (const key of [...entries.keys()]) {
        if (key === p || key.startsWith(p + "/")) entries.delete(key);
      }
    },
    symlink: (target, p) => {
      entries.set(p, { kind: "link", target });
    },
  };
}

async function main() {
  // ── Static boundary: the core talks only through the seam ──────────────
  ok(!SRC.includes("require("), "no require calls in the manager core");
  ok(!SRC.includes("fs."), "no filesystem access in the manager core");
  ok(!SRC.includes("fetch("), "no network calls in the manager core");
  ok(!SRC.includes("child_process"), "no child processes in the manager core");
  ok(!SRC.includes("process.env"), "no env reads in the manager core");
  ok(!/https?:\/\//.test(SRC), "no URLs in the manager core");
  ok(!SRC.includes("TextDecoder"), "no decoder globals in the manager core");

  // ── Slug validation (same rule as the web interpreter) ─────────────────
  ok(wd.validateSlug("my-shop") === "my-shop", "valid slug passes");
  ok(wd.validateSlug("My-Shop_2") === "my-shop_2", "uppercase is lowercased");
  ok(wd.validateSlug("shop1") === "shop1", "slug may start with a digit");
  assert.throws(() => wd.validateSlug(".."), /slug/, ".. is rejected");
  assert.throws(() => wd.validateSlug("/etc/passwd"), /slug/, "absolute path is rejected");
  assert.throws(() => wd.validateSlug("my shop"), /slug/, "space in name is rejected");
  assert.throws(() => wd.validateSlug(""), /empty/, "empty name is rejected");
  assert.throws(() => wd.validateSlug("a".repeat(65)), /too long/, "65-char name is rejected");
  pass += 8;
  console.log("  PASS slug rejects .., absolute paths, spaces, empty, too long");

  // ── Constructor: fail fast ─────────────────────────────────────────────
  const seam = createNodeFsSeam();
  assert.throws(() => wd.createWorkingDirManager({ root: "relative/path", fs: seam }), /absolute/, "relative root is rejected");
  assert.throws(() => wd.createWorkingDirManager({ root: "", fs: seam }), /absolute/, "empty root is rejected");
  assert.throws(() => wd.createWorkingDirManager({ root: "/tmp/x" }), /seam/, "missing seam is rejected");
  const brokenSeam = Object.assign({}, seam);
  delete brokenSeam.rm;
  assert.throws(() => wd.createWorkingDirManager({ root: "/tmp/x", fs: brokenSeam }), /missing rm/, "seam missing a method is rejected at construction");
  pass += 4;
  console.log("  PASS constructor fails fast on bad root or incomplete seam");

  // ── Fake seam: the core runs against any seam ──────────────────────────
  const fake = createFakeSeam();
  const fakeMgr = wd.createWorkingDirManager({ root: "/fake-root", fs: fake });
  let created = await fakeMgr.createProject({ name: "demo" });
  ok(created.workingDir === "/fake-root/demo", "fake seam: createProject returns the slot path");
  ok(created.projectId === "demo", "fake seam: project id is the slug");
  await assert.rejects(() => fakeMgr.createProject({ name: "demo" }), /already exists/, "fake seam: duplicate create is rejected");
  pass += 1;
  console.log("  PASS fake seam: duplicate create is rejected");
  let resolved = await fakeMgr.resolveProject("demo");
  ok(resolved.workingDir === "/fake-root/demo", "fake seam: resolveProject finds the project");
  await assert.rejects(() => fakeMgr.resolveProject("ghost"), /unknown project/, "fake seam: unknown slug fails closed");
  pass += 1;
  console.log("  PASS fake seam: unknown slug fails closed");
  await fakeMgr.writeFile("demo", "notes/todo.txt", "buy milk");
  ok((await fakeMgr.readFile("demo", "notes/todo.txt")) === "buy milk", "fake seam: write then read round-trips");
  ok(JSON.stringify(await fakeMgr.listFiles("demo", "notes")) === JSON.stringify(["todo.txt"]), "fake seam: listFiles shows the written file");
  ok(JSON.stringify(await fakeMgr.listProjects()) === JSON.stringify(["demo"]), "fake seam: listProjects shows the project");
  fake.symlink("/outside", "/fake-root/demo/escape");
  fake.entries.set("/outside", { kind: "dir" });
  await assert.rejects(() => fakeMgr.resolvePath("demo", "escape/secret.txt"), isWorkingDirError, "fake seam: link out of the project is refused");
  pass += 1;
  console.log("  PASS fake seam: link out of the project is refused");
  await fakeMgr.removeProject("demo");
  ok(JSON.stringify(await fakeMgr.listProjects()) === JSON.stringify([]), "fake seam: removeProject empties the list");

  // ── Real seam on a temp root ───────────────────────────────────────────
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "zc-wd-"));
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), "zc-wd-out-"));
  const deepBase = fs.mkdtempSync(path.join(os.tmpdir(), "zc-wd-deep-"));
  try {
    // Root that does not exist yet: createProject builds it. Kept in its own
    // temp dir: the manager treats every slug-named dir under a root as a
    // project (disk is the registry), so scaffolding must not share the
    // listing root.
    const deepRoot = path.join(deepBase, "nested", "projects");
    const deepMgr = wd.createWorkingDirManager({ root: deepRoot, fs: seam });
    const deep = await deepMgr.createProject({ name: "first" });
    ok(fs.existsSync(deep.workingDir), "missing root is created by createProject");
    ok(deep.workingDir === path.join(deepRoot, "first"), "workingDir is root + slug");

    const mgr = wd.createWorkingDirManager({ root, fs: seam });
    const a = await mgr.createProject({ name: "shop-a" });
    const b = await mgr.createProject({ name: "shop-b" });
    ok(a.name === "shop-a" && b.name === "shop-b", "two projects are created");
    ok(fs.statSync(a.workingDir).isDirectory(), "project dir is a real directory");
    await assert.rejects(() => mgr.createProject({ name: "shop-a" }), /already exists/, "duplicate create is rejected");
    pass += 1;
    console.log("  PASS duplicate create is rejected");
    await assert.rejects(() => mgr.createProject({ name: "bad name" }), /slug/, "bad slug is rejected at creation");

    resolved = await mgr.resolveProject("shop-a");
    ok(resolved.workingDir === path.join(root, "shop-a"), "resolveProject returns the slot path");
    await assert.rejects(() => mgr.resolveProject("ghost"), /unknown project/, "unknown slug fails closed");
    pass += 1;
    console.log("  PASS unknown slug fails closed");
    await assert.rejects(() => mgr.resolveProject(".."), /slug/, "dot-dot slug is rejected, never resolved");

    // ── resolvePath: normal cases ────────────────────────────────────────
    let p = await mgr.resolvePath("shop-a", "src/app.js");
    ok(p === path.join(root, "shop-a", "src", "app.js"), "nested path resolves inside the project");
    p = await mgr.resolvePath("shop-a", "");
    ok(p === path.join(root, "shop-a"), "empty relative path is the project dir itself");
    p = await mgr.resolvePath("shop-a", "src/../README.md");
    ok(p === path.join(root, "shop-a", "README.md"), ".. inside the project collapses to the project");

    // ── resolvePath: escapes ─────────────────────────────────────────────
    await assert.rejects(() => mgr.resolvePath("shop-a", "../shop-b/notes.txt"), isWorkingDirError, "sibling project is unreachable via ..");
    pass += 1;
    console.log("  PASS sibling project is unreachable via ..");
    await assert.rejects(() => mgr.resolvePath("shop-a", "../../etc/passwd"), isWorkingDirError, ".. above the root is refused");
    pass += 1;
    console.log("  PASS .. above the root is refused");
    await assert.rejects(() => mgr.resolvePath("shop-a", "/etc/passwd"), /relative/, "absolute path is refused");
    pass += 1;
    console.log("  PASS absolute path is refused");

    // ── Symlink escape: the Phase C UNVERIFIED item, verified here ───────
    fs.symlinkSync(outside, path.join(a.workingDir, "escape"));
    await assert.rejects(() => mgr.resolvePath("shop-a", "escape/secret.txt"), isWorkingDirError, "link to outside is refused on resolve");
    pass += 1;
    console.log("  PASS link to outside is refused on resolve");
    await assert.rejects(() => mgr.readFile("shop-a", "escape/secret.txt"), isWorkingDirError, "link to outside is refused on read");
    pass += 1;
    console.log("  PASS link to outside is refused on read");
    await assert.rejects(() => mgr.writeFile("shop-a", "escape/secret.txt", "x"), isWorkingDirError, "link to outside is refused on write");
    pass += 1;
    console.log("  PASS link to outside is refused on write");
    await assert.rejects(() => mgr.listFiles("shop-a", "escape"), isWorkingDirError, "link to outside is refused on list");
    pass += 1;
    console.log("  PASS link to outside is refused on list");

    fs.symlinkSync(b.workingDir, path.join(a.workingDir, "sibling"));
    await assert.rejects(() => mgr.resolvePath("shop-a", "sibling/notes.txt"), isWorkingDirError, "link to a sibling project is refused");
    pass += 1;
    console.log("  PASS link to a sibling project is refused");

    fs.symlinkSync(outside, path.join(a.workingDir, "outlink"));
    await assert.rejects(() => mgr.resolvePath("shop-a", "outlink/../evil.txt"), isWorkingDirError, "link followed by .. still escapes, and is refused");
    pass += 1;
    console.log("  PASS link followed by .. still escapes, and is refused");

    // Link inside the same project is fine.
    fs.mkdirSync(path.join(a.workingDir, "other"));
    fs.symlinkSync(path.join(a.workingDir, "other"), path.join(a.workingDir, "inner"));
    p = await mgr.resolvePath("shop-a", "inner/note.txt");
    ok(p === path.join(a.workingDir, "other", "note.txt"), "link inside the same project resolves to the real place");
    const written = await mgr.writeFile("shop-a", "inner/note.txt", "hello inside");
    ok(written.bytes === 12, "write through an inside link reports the byte count");
    ok((await mgr.readFile("shop-a", "other/note.txt")) === "hello inside", "write through an inside link lands in the real file");

    // Dangling link: a write through it would create the target outside.
    const ghostTarget = path.join(outside, "ghost.txt");
    fs.symlinkSync(ghostTarget, path.join(a.workingDir, "ghost"));
    await assert.rejects(() => mgr.writeFile("shop-a", "ghost", "x"), /symlink/, "write through a dangling link is refused");
    pass += 1;
    console.log("  PASS write through a dangling link is refused");
    ok(!fs.existsSync(ghostTarget), "refused write created nothing outside");

    // Project directory itself replaced by a link.
    const c = await mgr.createProject({ name: "shop-c" });
    fs.rmSync(c.workingDir, { recursive: true });
    fs.symlinkSync(outside, c.workingDir);
    await assert.rejects(() => mgr.resolveProject("shop-c"), isWorkingDirError, "linked project directory is refused on resolve");
    pass += 1;
    console.log("  PASS linked project directory is refused on resolve");
    await assert.rejects(() => mgr.removeProject("shop-c"), isWorkingDirError, "linked project directory is refused on remove");
    pass += 1;
    console.log("  PASS linked project directory is refused on remove");
    ok(!(await mgr.listProjects()).includes("shop-c"), "linked project is not listed as a project");
    fs.unlinkSync(c.workingDir);
    await mgr.removeProject("shop-c").catch(() => {});
    await assert.rejects(() => mgr.resolveProject("shop-c"), /unknown project/, "removed link leaves no project behind");
    pass += 1;
    console.log("  PASS removed link leaves no project behind");

    // ── read/write round trip ────────────────────────────────────────────
    const out = await mgr.writeFile("shop-b", "src/app.js", "console.log(1);");
    ok(out.path === path.join(b.workingDir, "src", "app.js"), "write returns the resolved path");
    ok(out.bytes === 15, "write returns the byte count");
    ok((await mgr.readFile("shop-b", "src/app.js")) === "console.log(1);", "read returns what was written");
    ok(fs.existsSync(path.join(b.workingDir, "src", "app.js")), "write created the parent directory");
    await assert.rejects(() => mgr.writeFile("shop-b", "../evil.txt", "x"), isWorkingDirError, "write outside via .. is refused");
    pass += 1;
    console.log("  PASS write outside via .. is refused");
    ok(!fs.existsSync(path.join(root, "evil.txt")), "refused write created nothing outside the project");
    await assert.rejects(() => mgr.writeFile("shop-b", "src", "x"), /directory/, "write to a directory is refused");
    pass += 1;
    console.log("  PASS write to a directory is refused");
    await assert.rejects(() => mgr.writeFile("shop-b", "big.txt", "x".repeat(wd.MAX_FILE_BYTES + 1)), /too large/, "write over the 16 MB cap is refused");
    pass += 1;
    console.log("  PASS write over the 16 MB cap is refused");
    await assert.rejects(() => mgr.readFile("shop-b", "missing.txt"), /cannot read/, "read of a missing file fails closed");
    pass += 1;
    console.log("  PASS read of a missing file fails closed");

    // ── Listing ──────────────────────────────────────────────────────────
    await mgr.createProject({ name: "zeta" });
    await mgr.createProject({ name: "alpha" });
    let listed = await mgr.listProjects();
    ok(JSON.stringify(listed) === JSON.stringify(["alpha", "shop-a", "shop-b", "zeta"]), "listProjects returns sorted slugs");
    listed = await mgr.listFiles("shop-b");
    ok(JSON.stringify(listed) === JSON.stringify(["src"]), "listFiles shows the project top level");
    listed = await mgr.listFiles("shop-b", "src");
    ok(JSON.stringify(listed) === JSON.stringify(["app.js"]), "listFiles shows a subdirectory");
    await assert.rejects(() => mgr.listFiles("shop-b", "src/app.js"), /not a directory/, "listFiles on a file is refused");
    pass += 1;
    console.log("  PASS listFiles on a file is refused");
    await assert.rejects(() => mgr.listFiles("ghost"), /unknown project/, "listFiles on an unknown project fails closed");
    pass += 1;
    console.log("  PASS listFiles on an unknown project fails closed");

    // ── Removal ──────────────────────────────────────────────────────────
    const removed = await mgr.removeProject("zeta");
    ok(removed.removed === true && removed.name === "zeta", "removeProject reports the removal");
    ok(!fs.existsSync(path.join(root, "zeta")), "removeProject deletes the directory");
    await assert.rejects(() => mgr.removeProject("zeta"), /unknown project/, "second remove fails closed");
    pass += 1;
    console.log("  PASS second remove fails closed");

    // ── UX: the web interpreter wired to this manager ───────────────────
    let session = await interp.interpret({
      channel: "web-chat",
      input: "create project My-Shop",
      delegates: {
        createProject: async ({ name }) => mgr.createProject({ name }),
      },
    });
    ok(session.intent === "project_create", "UX: interpreter project_create reaches the manager");
    ok(session.project.workingDir === path.join(root, "my-shop"), "UX: interpreter returns the manager's working dir");
    ok(fs.existsSync(session.project.workingDir), "UX: the working dir exists on disk");
    await mgr.writeFile("my-shop", "README.md", "# My Shop");
    ok((await mgr.readFile("my-shop", "README.md")) === "# My Shop", "UX: files land in the interpreter-created project");
    session = await interp.interpret({
      channel: "web-chat",
      input: "create project shop-a",
      delegates: {
        createProject: async ({ name }) => mgr.createProject({ name }),
      },
    }).catch((error) => error);
    ok(session && session.code === "ZC_WORKING_DIR", "UX: duplicate project from the web fails closed with the manager error");

    console.log("\nWEB TESTS: " + pass + " passed, 0 failed");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(outside, { recursive: true, force: true });
    fs.rmSync(deepBase, { recursive: true, force: true });
  }
}

main().catch((error) => {
  console.error("FAIL:", error);
  process.exit(1);
});
