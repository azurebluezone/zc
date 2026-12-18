"use strict";

const { spawn } = require("node:child_process");

let child = null;

function listen(port, script, model) {
  child = spawn(process.execPath, [script], {
    env: Object.assign({}, process.env, { CANNED_PORT: String(port), CANNED_MODEL: String(model) }),
    stdio: ["ignore", "ignore", "inherit"],
  });
  return child;
}

function stop() {
  if (child && !child.killed) child.kill();
  child = null;
}

module.exports = { listen, stop };
