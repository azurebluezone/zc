// Phase I tests: two roots one resolver + UDS head/manifest transfer.
// Static proof (core has no host imports) + function tests on a fake
// in-memory seam (proving the core runs against any seam) + real temp-root
// integration with the real working-dir manager, the real node fs seam and
// the real sha256 hash seam + UX tests for the full
// create -> write -> resolve -> manifest -> transfer -> verify flow.
"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const fsp = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const crypto = require("node:crypto");
const paths = require("./paths.js");
const wd = require("../../modules/web/working-dir.js");
const { createNodeFsSeam } = require("../../modules/web/node-fs-seam.js");
const { createNodeHash } = require("./node-hash-seam.js");

const SRC = fs.readFileSync(path.join(__dirname, "paths.js"), "utf8");

let pass = 0;
function ok(cond, label) {
  assert.ok(cond, label);
  pass += 1;
  console.log("  PASS " + label);
}

function throwsSync(fn, pattern, label) {
  assert.throws(fn, pattern, label);
  pass += 1;
  console.log("  PASS " + label);
}

async function rejects(promiseFn, pattern, label) {
  await assert.rejects(promiseFn, pattern, label);
  pass += 1;
  console.log("  PASS " + label);
}

function isPathError(error) {
  return error && error.code === "ZC_PATHS";
}

function isTransferError(error) {
  return error && error.code === "ZC_TRANSFER";
}

// Minimal in-memory seam: proves the core works against any seam, not just
// the node adapter. Paths are absolute; links resolve through realpath.
function createFakeSeam() {
  const entries = new Map();
  entries.set("/", { kind: "dir" });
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
  function childrenOf(p) {
    const out = [];
    for (const key of entries.keys()) {
      if (key !== p && parentOf(key) === p) out.push(baseOf(key));
    }
    return out.sort();
  }
  async function realpath(p) {
    let parts = p.split("/").filter(Boolean);
    for (let hop = 0; hop < 16; hop += 1) {
      const resolved = [];
      let hitLink = false;
      for (let i = 0; i < parts.length; i += 1) {
        const cur = "/" + [...resolved, parts[i]].join("/");
        const entry = entries.get(cur);
        if (entry && entry.kind === "link") {
          parts = [...entry.target.split("/").filter(Boolean), ...parts.slice(i + 1)];
          hitLink = true;
          break;
        }
        resolved.push(parts[i]);
      }
      if (!hitLink) {
        const full = "/" + resolved.join("/");
        if (full !== "/" && !entries.has(full)) throw enoent(p);
        return full;
      }
    }
    const e = new Error("ELOOP: too many symbolic links, " + p);
    e.code = "ELOOP";
    throw e;
  }
  async function mkdir(p, options) {
    const parts = p.split("/").filter(Boolean);
    let cur = "/";
    for (const part of parts) {
      cur = cur === "/" ? "/" + part : cur + "/" + part;
      const entry = entries.get(cur);
      if (entry) {
        if (entry.kind !== "dir") throw new Error("ENOTDIR: not a directory, " + p);
        continue;
      }
      if (!options || !options.recursive) throw enoent(p);
      entries.set(cur, { kind: "dir" });
    }
  }
  async function lstat(p) {
    const entry = entries.get(p);
    if (!entry) throw enoent(p);
    return stats(entry);
  }
  async function stat(p) {
    const real = await realpath(p);
    const entry = entries.get(real);
    if (!entry) throw enoent(p);
    return stats(entry);
  }
  async function readFile(p) {
    const real = await realpath(p);
    const entry = entries.get(real);
    if (!entry) throw enoent(p);
    if (entry.kind === "dir") {
      const e = new Error("EISDIR: illegal operation on a directory, " + p);
      e.code = "EISDIR";
      throw e;
    }
    return entry.content;
  }
  async function writeFile(p, data) {
    const parent = parentOf(p);
    const parentEntry = entries.get(parent);
    if (!parentEntry || parentEntry.kind !== "dir") throw enoent(p);
    const existing = entries.get(p);
    if (existing && existing.kind === "dir") {
      const e = new Error("EISDIR: illegal operation on a directory, " + p);
      e.code = "EISDIR";
      throw e;
    }
    entries.set(p, { kind: "file", content: String(data) });
  }
  async function readdir(p) {
    const real = await realpath(p);
    const entry = entries.get(real);
    if (!entry) throw enoent(p);
    if (entry.kind !== "dir") {
      const e = new Error("ENOTDIR: not a directory, " + p);
      e.code = "ENOTDIR";
      throw e;
    }
    return childrenOf(real);
  }
  async function rm(p, options) {
    const entry = entries.get(p);
    if (!entry) {
      if (options && options.force) return;
      throw enoent(p);
    }
    if (options && options.recursive) {
      for (const key of [...entries.keys()]) {
        if (key === p || key.startsWith(p + "/")) entries.delete(key);
      }
      return;
    }
    entries.delete(p);
  }
  return {
    entries,
    mkdir,
    realpath,
    lstat,
    stat,
    readFile,
    writeFile,
    readdir,
    rm,
    link: (target, linkPath) => entries.set(linkPath, { kind: "link", target }),
  };
}

// Deterministic fake hash for unit tests: distinct content gives distinct
// output, so tamper tests are meaningful without real crypto. The output
// is hex-only, because a manifest entry must carry a hex hash.
function fakeHash(content) {
  let sum = 0;
  for (let i = 0; i < content.length; i += 1) sum = (sum + content.charCodeAt(i)) >>> 0;
  return "a" + content.length.toString(16) + sum.toString(16);
}

function createFakeTransport() {
  const queue = [];
  return {
    queue,
    send: async (frame) => {
      queue.push(frame);
    },
    receive: async () => (queue.length ? queue.shift() : null),
  };
}

async function seedProject(mgr, slug, files) {
  await mgr.createProject({ name: slug });
  for (const [rel, content] of Object.entries(files)) {
    await mgr.writeFile(slug, rel, content);
  }
}

async function makeWorld() {
  const seam = createFakeSeam();
  await seam.mkdir("/g", { recursive: true });
  await seam.mkdir("/w", { recursive: true });
  const mgr = wd.createWorkingDirManager({ root: "/w", fs: seam });
  const resolver = paths.createPathResolver({ globalRoot: "/g", globalFs: seam, workingDir: mgr });
  return { seam, mgr, resolver };
}

async function main() {
  // ---- Static proof: the core talks only through its seams. ----
  ok(!/require\s*\(/.test(SRC), "core has zero require calls");
  for (const name of [
    "createPathResolver",
    "buildTransferHead",
    "headFromManifest",
    "buildManifest",
    "verifyTransfer",
    "sendDirectory",
    "receiveDirectory",
    "PathError",
    "TransferError",
  ]) {
    ok(typeof paths[name] === "function", "core exports " + name);
  }
  ok(
    createNodeHash().hash("abc") ===
      "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad",
    "node hash seam is sha256 hex",
  );

  // ---- Resolver construction fails closed. ----
  {
    const seam = createFakeSeam();
    await seam.mkdir("/w", { recursive: true });
    const mgr = wd.createWorkingDirManager({ root: "/w", fs: seam });
    throwsSync(
      () => paths.createPathResolver({ globalRoot: "g", globalFs: seam, workingDir: mgr }),
      /absolute/,
      "relative global root is refused",
    );
    throwsSync(
      () => paths.createPathResolver({ globalRoot: "/g\0x", globalFs: seam, workingDir: mgr }),
      /absolute/,
      "global root with NUL is refused",
    );
    throwsSync(
      () => paths.createPathResolver({ globalRoot: "/g/../x", globalFs: seam, workingDir: mgr }),
      /must not contain \.\./,
      "global root with .. is refused",
    );
    const thin = { realpath: seam.realpath, readFile: seam.readFile };
    throwsSync(
      () => paths.createPathResolver({ globalRoot: "/g", globalFs: thin, workingDir: mgr }),
      /missing readdir/,
      "global seam missing a method is refused",
    );
    const thinMgr = { root: "/w", resolvePath: mgr.resolvePath, readFile: mgr.readFile, listFiles: mgr.listFiles };
    throwsSync(
      () => paths.createPathResolver({ globalRoot: "/g", globalFs: seam, workingDir: thinMgr }),
      /missing writeFile/,
      "manager missing a method is refused",
    );
    throwsSync(
      () => paths.createPathResolver({ globalRoot: "/g", globalFs: seam, workingDir: { resolvePath: 1 } }),
      /missing root/,
      "manager without a root is refused",
    );
    throwsSync(
      () => paths.createPathResolver({ globalRoot: "/w", globalFs: seam, workingDir: mgr }),
      /overlap/,
      "global root equal to the working-dir root is refused",
    );
    throwsSync(
      () => paths.createPathResolver({ globalRoot: "/w/sub", globalFs: seam, workingDir: mgr }),
      /overlap/,
      "global root inside the working-dir root is refused",
    );
    throwsSync(
      () => paths.createPathResolver({ globalRoot: "/", globalFs: seam, workingDir: mgr }),
      /overlap/,
      "working-dir root inside the global root is refused",
    );
  }

  // ---- Resolve: one logical path, exactly one root. ----
  {
    const { seam, mgr, resolver } = await makeWorld();
    await seam.writeFile("/g/shared.json", '{"shared":true}');
    await seam.mkdir("/g/personas", { recursive: true });
    await seam.writeFile("/g/personas/code-guru.json", '{"domain":"code"}');
    await seedProject(mgr, "shop-a", { "src/app.js": "console.log(1);\n", "notes.txt": "hello" });
    const g = await resolver.resolve("global/personas/code-guru.json");
    ok(g.root === "global" && g.path === "/g/personas/code-guru.json", "global file resolves under the global root");
    const p = await resolver.resolve("project/shop-a/src/app.js");
    ok(p.root === "project" && p.project === "shop-a" && p.path === "/w/shop-a/src/app.js", "project file resolves under the working dir");
    const gr = await resolver.resolve("global");
    ok(gr.path === "/g", "global root itself resolves");
    const pr = await resolver.resolve("project/shop-a");
    ok(pr.path === "/w/shop-a", "project directory itself resolves");
    await rejects(() => resolver.resolve("src/app.js"), /must start with global/, "bare relative path is refused");
    await rejects(() => resolver.resolve("/g/shared.json"), /must be relative/, "absolute path is refused");
    await rejects(() => resolver.resolve(""), /non-empty/, "empty logical path is refused");
    await rejects(() => resolver.resolve("project"), /needs a slug/, "project without a slug is refused");
    await rejects(() => resolver.resolve("project/ghost/x.js"), /unknown project/, "unknown project is refused");
    await rejects(() => resolver.resolve("project/bad slug!/x.js"), /slug/, "bad project slug is refused");
    await rejects(() => resolver.resolve("global/x\0y"), /NUL/, "NUL in a logical path is refused");
    await rejects(() => resolver.resolve("global/../w/shop-a/notes.txt"), /escapes the global root/, "global .. escape is refused");
    await rejects(() => resolver.resolve("project/shop-a/../../evil.txt"), /escapes the project/, "project .. escape is refused");
    await rejects(
      () => resolver.resolve("project/global/x.js"),
      /unknown project/,
      "project/global does not fall through to the global root",
    );
  }

  // ---- Read / write / list through the resolver. ----
  {
    const { seam, mgr, resolver } = await makeWorld();
    await seam.writeFile("/g/shared.json", '{"shared":true}');
    await seedProject(mgr, "shop-a", { "src/app.js": "v1", "src/util.js": "v2" });
    ok((await resolver.readFile("global/shared.json")) === '{"shared":true}', "global file reads through the resolver");
    ok((await resolver.readFile("project/shop-a/src/app.js")) === "v1", "project file reads through the resolver");
    await rejects(() => resolver.readFile("global/missing.json"), /cannot read/, "missing global file fails closed");
    ok(JSON.stringify(await resolver.listFiles("global")) === '["shared.json"]', "global root lists its names sorted");
    ok(
      JSON.stringify(await resolver.listFiles("project/shop-a/src")) === '["app.js","util.js"]',
      "project subdirectory lists its names",
    );
    await resolver.writeFile("project/shop-a/notes.txt", "written");
    ok((await resolver.readFile("project/shop-a/notes.txt")) === "written", "project file writes through the resolver");
    await rejects(
      () => resolver.writeFile("global/new.json", "x"),
      /read-only/,
      "writing to the global root is refused",
    );
    await rejects(
      () => resolver.writeFile("project/shop-a/../evil.txt", "x"),
      /escapes the project/,
      "writing outside the project is refused",
    );
    await rejects(() => resolver.listFiles("project/ghost"), /unknown project/, "listing an unknown project fails closed");
  }

  // ---- Transfer head. ----
  {
    const head = paths.buildTransferHead({ project: "shop-a", fileCount: 3, totalBytes: 42 });
    ok(
      head.protocol === "zombiecoder-dir-transfer" && head.version === 1 && head.fileCount === 3 && head.totalBytes === 42,
      "head carries protocol, version, project, count and bytes",
    );
    throwsSync(
      () => paths.buildTransferHead({ project: "shop-a", fileCount: -1, totalBytes: 0 }),
      /fileCount/,
      "negative fileCount is refused",
    );
    throwsSync(
      () => paths.buildTransferHead({ project: "shop-a", fileCount: 0, totalBytes: 1.5 }),
      /totalBytes/,
      "non-integer totalBytes is refused",
    );
    throwsSync(() => paths.buildTransferHead({ project: "", fileCount: 0, totalBytes: 0 }), /project name/, "empty project is refused");
    throwsSync(
      () => paths.buildTransferHead({ project: "a/b", fileCount: 0, totalBytes: 0 }),
      /project name/,
      "project with a slash is refused",
    );
    const manifest = {
      protocol: "zombiecoder-dir-transfer",
      version: 1,
      project: "shop-a",
      files: [
        { path: "a.txt", size: 5, hash: "aa" },
        { path: "b.txt", size: 7, hash: "bb" },
      ],
    };
    const derived = paths.headFromManifest(manifest);
    ok(derived.fileCount === 2 && derived.totalBytes === 12, "head derived from a manifest counts files and bytes");
    throwsSync(
      () => paths.headFromManifest({ ...manifest, files: [{ path: "a.txt", size: 5, hash: "ZZ" }] }),
      /hex hash/,
      "head from a manifest with a bad hash is refused",
    );
  }

  // ---- Manifest build. ----
  {
    const { mgr } = await makeWorld();
    await seedProject(mgr, "shop-a", {
      "src/app.js": "console.log(1);\n",
      "src/util.js": "helper",
      "notes.txt": "hello",
      ".keep": "",
    });
    const manifest = await paths.buildManifest({ workingDir: mgr, project: "shop-a", hash: fakeHash });
    ok(
      JSON.stringify(manifest.files.map((f) => f.path)) === '[".keep","notes.txt","src/app.js","src/util.js"]',
      "manifest entries are sorted by path, dotfiles included",
    );
    const util = manifest.files.find((f) => f.path === "src/util.js");
    ok(util.size === 6 && util.hash === fakeHash("helper"), "manifest size and hash match the content");
    const again = await paths.buildManifest({ workingDir: mgr, project: "shop-a", hash: fakeHash });
    ok(JSON.stringify(again) === JSON.stringify(manifest), "manifest build is deterministic");
    await seedProject(mgr, "empty", {});
    const empty = await paths.buildManifest({ workingDir: mgr, project: "empty", hash: fakeHash });
    ok(empty.files.length === 0, "an empty project builds an empty manifest");
    await mgr.writeFile("shop-a", "src/util.js", "changed");
    const changed = await paths.buildManifest({ workingDir: mgr, project: "shop-a", hash: fakeHash });
    ok(
      changed.files.find((f) => f.path === "src/util.js").hash !== util.hash,
      "changed content changes the manifest hash",
    );
    await rejects(
      () => paths.buildManifest({ workingDir: mgr, project: "ghost", hash: fakeHash }),
      /cannot list project files/,
      "manifest for an unknown project fails closed",
    );
    await rejects(
      () => paths.buildManifest({ workingDir: mgr, project: "shop-a" }),
      /hash function is required/,
      "manifest without a hash function is refused",
    );
  }

  // ---- Manifest: multibyte size is bytes, not characters. ----
  {
    const { mgr } = await makeWorld();
    await seedProject(mgr, "shop-a", { "uni.txt": "café ☃" });
    const manifest = await paths.buildManifest({ workingDir: mgr, project: "shop-a", hash: fakeHash });
    ok(manifest.files[0].size === 9, "multibyte content is sized in bytes (9, not 6)");
    const real = await paths.buildManifest({ workingDir: mgr, project: "shop-a", hash: createNodeHash().hash });
    ok(
      real.files[0].hash === crypto.createHash("sha256").update("café ☃", "utf8").digest("hex"),
      "manifest hash matches real sha256",
    );
  }

  // ---- verifyTransfer fails closed on every mismatch. ----
  {
    const head = paths.buildTransferHead({ project: "shop-a", fileCount: 2, totalBytes: 11 });
    const manifest = {
      protocol: "zombiecoder-dir-transfer",
      version: 1,
      project: "shop-a",
      files: [
        { path: "a.txt", size: 5, hash: fakeHash("hello") },
        { path: "b.txt", size: 6, hash: fakeHash("world!") },
      ],
    };
    const received = [
      { path: "a.txt", content: "hello" },
      { path: "b.txt", content: "world!" },
    ];
    const good = await paths.verifyTransfer(head, manifest, received, fakeHash);
    ok(good.ok === true && good.fileCount === 2 && good.totalBytes === 11, "matching head, manifest and files verify");
    await rejects(
      () => paths.verifyTransfer(head, manifest, received.slice(0, 1), fakeHash),
      /missing file: b\.txt/,
      "a missing file is refused",
    );
    await rejects(
      () => paths.verifyTransfer(head, manifest, [...received, { path: "c.txt", content: "x" }], fakeHash),
      /extra file/,
      "an extra file is refused",
    );
    await rejects(
      () => paths.verifyTransfer(head, manifest, [{ path: "a.txt", content: "helloo" }, received[1]], fakeHash),
      /size mismatch/,
      "a size mismatch is refused",
    );
    await rejects(
      () =>
        paths.verifyTransfer(
          head,
          { ...manifest, files: [{ path: "a.txt", size: 5, hash: fakeHash("other") }, manifest.files[1]] },
          received,
          fakeHash,
        ),
      /hash mismatch/,
      "a hash mismatch is refused",
    );
    await rejects(
      () => paths.verifyTransfer({ ...head, fileCount: 3 }, manifest, received, fakeHash),
      /fileCount/,
      "a head count mismatch is refused",
    );
    await rejects(
      () => paths.verifyTransfer({ ...head, totalBytes: 12 }, manifest, received, fakeHash),
      /totalBytes/,
      "a head bytes mismatch is refused",
    );
    await rejects(
      () => paths.verifyTransfer({ ...head, project: "shop-b" }, manifest, received, fakeHash),
      /different projects/,
      "head and manifest naming different projects is refused",
    );
    await rejects(
      () => paths.verifyTransfer({ ...head, version: 2 }, manifest, received, fakeHash),
      /unsupported version/,
      "a head with an unsupported version is refused",
    );
    await rejects(
      () => paths.verifyTransfer(head, { ...manifest, files: [...manifest.files].reverse() }, received, fakeHash),
      /sorted and unique/,
      "an unsorted manifest is refused",
    );
    await rejects(
      () =>
        paths.verifyTransfer(
          head,
          { ...manifest, files: [manifest.files[0], manifest.files[0], manifest.files[1]] },
          received,
          fakeHash,
        ),
      /sorted and unique/,
      "a duplicate path in the manifest is refused",
    );
    await rejects(
      () =>
        paths.verifyTransfer(
          head,
          { ...manifest, files: [{ path: "a.txt", size: -1, hash: fakeHash("hello") }, manifest.files[1]] },
          received,
          fakeHash,
        ),
      /non-negative integer size/,
      "a manifest entry with a negative size is refused",
    );
    await rejects(
      () =>
        paths.verifyTransfer(
          head,
          { ...manifest, files: [{ path: "a.txt", size: 5, hash: "NOTHEX" }, manifest.files[1]] },
          received,
          fakeHash,
        ),
      /hex hash/,
      "a manifest entry with a non-hex hash is refused",
    );
    await rejects(
      () => paths.verifyTransfer(head, manifest, [{ path: "a.txt", content: 5 }, received[1]], fakeHash),
      /string content/,
      "received content that is not a string is refused",
    );
    await rejects(
      () => paths.verifyTransfer(head, manifest, received),
      /hash function is required/,
      "verify without a hash function is refused",
    );
  }

  // ---- Transport round-trips: local sends no content, remote sends it. ----
  {
    const { mgr } = await makeWorld();
    await seedProject(mgr, "shop-a", { "a.txt": "hello", "sub/b.txt": "world!" });
    const localTransport = createFakeTransport();
    const sent = await paths.sendDirectory({ workingDir: mgr, project: "shop-a", hash: fakeHash, transport: localTransport });
    ok(sent.mode === "local" && sent.frames === 2 && sent.contentBytes === 0, "local send is head + manifest only, zero content bytes");
    ok(
      localTransport.queue.every((f) => f.type === "head" || f.type === "manifest"),
      "local frames carry no file content",
    );
    const receivedLocal = await paths.receiveDirectory({
      workingDir: mgr,
      project: "shop-a",
      hash: fakeHash,
      transport: localTransport,
      mode: "local",
    });
    ok(receivedLocal.ok === true && receivedLocal.frames === 2, "local receive verifies from the local disk");

    const remoteTransport = createFakeTransport();
    const sentRemote = await paths.sendDirectory({
      workingDir: mgr,
      project: "shop-a",
      hash: fakeHash,
      transport: remoteTransport,
      mode: "remote",
    });
    ok(sentRemote.frames === 4 && sentRemote.contentBytes === 11, "remote send is head + manifest + one frame per file");
    const receivedRemote = await paths.receiveDirectory({
      workingDir: mgr,
      project: "shop-a",
      hash: fakeHash,
      transport: remoteTransport,
      mode: "remote",
    });
    ok(receivedRemote.ok === true && receivedRemote.frames === 4, "remote receive verifies the content frames");

    // Tampered manifest: a valid-looking hash that does not match the disk.
    const t1 = createFakeTransport();
    await paths.sendDirectory({ workingDir: mgr, project: "shop-a", hash: fakeHash, transport: t1 });
    t1.queue[1].manifest.files[0].hash = "0000000000000000";
    await rejects(
      () => paths.receiveDirectory({ workingDir: mgr, project: "shop-a", hash: fakeHash, transport: t1, mode: "local" }),
      /hash mismatch/,
      "a tampered manifest hash is refused on receive",
    );
    // Tampered disk: the manifest is honest, the file changed after sending.
    const t2 = createFakeTransport();
    await paths.sendDirectory({ workingDir: mgr, project: "shop-a", hash: fakeHash, transport: t2 });
    await mgr.writeFile("shop-a", "a.txt", "HELLO");
    await rejects(
      () => paths.receiveDirectory({ workingDir: mgr, project: "shop-a", hash: fakeHash, transport: t2, mode: "local" }),
      /hash mismatch/,
      "a file changed after sending is refused on receive",
    );
    await mgr.writeFile("shop-a", "a.txt", "hello");
    // Tampered content frame in remote mode.
    const t3 = createFakeTransport();
    await paths.sendDirectory({ workingDir: mgr, project: "shop-a", hash: fakeHash, transport: t3, mode: "remote" });
    t3.queue[2].content = "HELLO";
    await rejects(
      () => paths.receiveDirectory({ workingDir: mgr, project: "shop-a", hash: fakeHash, transport: t3, mode: "remote" }),
      /hash mismatch/,
      "a tampered content frame is refused on receive",
    );
    // A content frame on a local transfer is a protocol error.
    const t4 = createFakeTransport();
    await paths.sendDirectory({ workingDir: mgr, project: "shop-a", hash: fakeHash, transport: t4, mode: "remote" });
    await rejects(
      () => paths.receiveDirectory({ workingDir: mgr, project: "shop-a", hash: fakeHash, transport: t4, mode: "local" }),
      /not allowed on a local transfer/,
      "a content frame on a local transfer is refused",
    );
    // Wrong frame order.
    const t5 = createFakeTransport();
    await paths.sendDirectory({ workingDir: mgr, project: "shop-a", hash: fakeHash, transport: t5 });
    t5.queue.reverse();
    await rejects(
      () => paths.receiveDirectory({ workingDir: mgr, project: "shop-a", hash: fakeHash, transport: t5, mode: "local" }),
      /head frame missing/,
      "a manifest-first transfer is refused",
    );
    // Missing manifest frame.
    const t6 = createFakeTransport();
    await t6.send({ type: "head", head: paths.headFromManifest(await paths.buildManifest({ workingDir: mgr, project: "shop-a", hash: fakeHash })) });
    await rejects(
      () => paths.receiveDirectory({ workingDir: mgr, project: "shop-a", hash: fakeHash, transport: t6, mode: "local" }),
      /manifest frame missing/,
      "a transfer without a manifest frame is refused",
    );
    // Transfer for one project, received as another.
    const t7 = createFakeTransport();
    await paths.sendDirectory({ workingDir: mgr, project: "shop-a", hash: fakeHash, transport: t7 });
    await rejects(
      () => paths.receiveDirectory({ workingDir: mgr, project: "shop-b", hash: fakeHash, transport: t7, mode: "local" }),
      /different project/,
      "receiving one project's transfer as another project is refused",
    );
    await rejects(
      () => paths.sendDirectory({ workingDir: mgr, project: "shop-a", hash: fakeHash, transport: {}, mode: "local" }),
      /transport with send is required/,
      "send without a transport is refused",
    );
    await rejects(
      () => paths.sendDirectory({ workingDir: mgr, project: "shop-a", hash: fakeHash, transport: createFakeTransport(), mode: "far" }),
      /local or remote/,
      "an unknown transfer mode is refused",
    );
  }

  // ---- Real filesystem: symlink escape and physical overlap. ----
  {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "paths-test-"));
    try {
      const globalRoot = path.join(tmp, "global");
      const projectsRoot = path.join(tmp, "projects");
      fs.mkdirSync(globalRoot, { recursive: true });
      fs.mkdirSync(projectsRoot, { recursive: true });
      fs.writeFileSync(path.join(globalRoot, "shared.json"), '{"shared":true}');
      const seam = createNodeFsSeam();
      const mgr = wd.createWorkingDirManager({ root: projectsRoot, fs: seam });
      const resolver = paths.createPathResolver({ globalRoot, globalFs: seam, workingDir: mgr });
      await mgr.createProject({ name: "shop-a" });
      await mgr.writeFile("shop-a", "a.txt", "hello");
      ok(
        (await resolver.readFile("global/shared.json")) === '{"shared":true}',
        "real global file reads through the resolver",
      );
      // A link inside the global root pointing outside.
      fs.symlinkSync("/etc", path.join(globalRoot, "escape"));
      await rejects(
        () => resolver.readFile("global/escape/passwd"),
        /escapes the global root/,
        "a global symlink to the outside is refused",
      );
      // A link inside a project pointing at a global file.
      fs.symlinkSync(path.join(globalRoot, "shared.json"), path.join(projectsRoot, "shop-a", "leak"));
      await rejects(
        () => resolver.readFile("project/shop-a/leak"),
        /escapes the project/,
        "a project symlink to a global file is refused",
      );
      // A global root that is a symlink into the projects root.
      const alias = path.join(tmp, "alias");
      fs.symlinkSync(projectsRoot, alias);
      const aliased = paths.createPathResolver({ globalRoot: alias, globalFs: seam, workingDir: mgr });
      await rejects(() => aliased.resolve("global/shared.json"), /overlap/, "a symlinked global root overlapping the projects root is refused");
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  }

  // ---- UX: full flow, then a changed file breaks the next transfer. ----
  {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "paths-ux-"));
    try {
      const globalRoot = path.join(tmp, "global");
      const projectsRoot = path.join(tmp, "projects");
      fs.mkdirSync(globalRoot, { recursive: true });
      fs.mkdirSync(projectsRoot, { recursive: true });
      fs.writeFileSync(path.join(globalRoot, "personas.json"), '{"personas":9}');
      const seam = createNodeFsSeam();
      const mgr = wd.createWorkingDirManager({ root: projectsRoot, fs: seam });
      const resolver = paths.createPathResolver({ globalRoot, globalFs: seam, workingDir: mgr });
      const hash = createNodeHash().hash;
      await mgr.createProject({ name: "shop-a" });
      await mgr.writeFile("shop-a", "src/app.js", "console.log(1);\n");
      await mgr.writeFile("shop-a", "notes.txt", "hello");
      ok(
        (await resolver.readFile("global/personas.json")) === '{"personas":9}',
        "UX: shared global data reads through the same resolver",
      );
      ok(
        (await resolver.resolve("project/shop-a/src/app.js")).path === path.join(projectsRoot, "shop-a", "src/app.js"),
        "UX: project file resolves to its working-dir path",
      );
      const transport = createFakeTransport();
      const sent = await paths.sendDirectory({ workingDir: mgr, project: "shop-a", hash, transport });
      ok(sent.frames === 2 && sent.contentBytes === 0, "UX: local transfer sends head + manifest, no content");
      const got = await paths.receiveDirectory({ workingDir: mgr, project: "shop-a", hash, transport, mode: "local" });
      ok(got.ok === true && got.fileCount === 2, "UX: local transfer verifies from disk");
      await mgr.writeFile("shop-a", "notes.txt", "changed after sending");
      const transport2 = createFakeTransport();
      await paths.sendDirectory({ workingDir: mgr, project: "shop-a", hash, transport: transport2 });
      await mgr.writeFile("shop-a", "notes.txt", "changed after sendin!");
      await rejects(
        () => paths.receiveDirectory({ workingDir: mgr, project: "shop-a", hash, transport: transport2, mode: "local" }),
        /hash mismatch/,
        "UX: a file changed after sending breaks the next transfer",
      );
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  }

  console.log("\nPATHS TESTS: " + pass + " passed, 0 failed");
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
