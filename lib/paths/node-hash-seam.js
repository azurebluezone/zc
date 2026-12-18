// Production hash seam for Phase I directory transfer.
// One function: sha256 over the UTF-8 bytes of a string, hex output. The
// paths core never imports this file — the caller builds the seam and
// injects it, so the core stays free of host imports and testable against
// any hash function.
"use strict";

const crypto = require("node:crypto");

function createNodeHash() {
  return {
    hash: (content) => crypto.createHash("sha256").update(String(content), "utf8").digest("hex"),
  };
}

module.exports = { createNodeHash };
