// Production filesystem seam for the working-dir manager (Phase E, step 2).
// A thin wrapper over node:fs/promises: one function per seam method, no
// policy of its own. The manager core never imports this file — the caller
// builds the seam and injects it, so the core stays free of host imports
// and testable against a fake seam.
"use strict";

const fsp = require("node:fs/promises");

function createNodeFsSeam() {
  return {
    mkdir: (path, options) => fsp.mkdir(path, options),
    realpath: (path) => fsp.realpath(path),
    lstat: (path) => fsp.lstat(path),
    stat: (path) => fsp.stat(path),
    readFile: (path, encoding) => fsp.readFile(path, encoding),
    writeFile: (path, data, encoding) => fsp.writeFile(path, data, encoding),
    readdir: (path) => fsp.readdir(path),
    rm: (path, options) => fsp.rm(path, options),
  };
}

module.exports = { createNodeFsSeam };
