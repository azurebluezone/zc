// Unit tests for modules/pusher/pusher.js (Phase AF, gap #72).
//
// The in-house SSE pusher: same five function names as the old
// Pusher.com client (triggerPusherEvent/pushLog/pushAgentStatus/
// pushOutput/pushDone, channel "mission-barisal"), delivered locally
// to authenticated subscribers instead of api-<cluster>.pusher.com.
// Tested: auth gate (no user, no subscribe), unknown channel, the
// four helpers' frames, masking (a real model name in a pushed
// payload is replaced by its alias), subscriber + queue caps, dead
// client cleanup, and never-throw delivery.
//
// Run: node modules/pusher/test-pusher.js
"use strict";

const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const { createPusher, MISSION_CHANNEL, EVENTS } = require("./pusher");

let passed = 0;
let failed = 0;
function check(name, actual, want) {
  try {
    assert.deepEqual(actual, want);
    passed += 1;
  } catch {
    failed += 1;
    console.error("FAIL " + name + ": got " + JSON.stringify(actual) + ", want " + JSON.stringify(want));
  }
}
function ok(name, cond) {
  if (cond) {
    passed += 1;
  } else {
    failed += 1;
    console.error("FAIL " + name);
  }
}

// A fake SSE response: records frames, can refuse to buffer (write
// returns false) or die (write throws), and emits "close" like a real
// socket when the client disconnects.
class FakeRes extends EventEmitter {
  constructor() {
    super();
    this.frames = [];
    this.head = null;
    this.ended = false;
    this.destroyed = false;
    this.writeReturns = true;
    this.writeThrows = false;
  }
  writeHead(status, headers) {
    this.head = { status, headers };
  }
  write(frame) {
    if (this.writeThrows) throw new Error("socket dead");
    this.frames.push(frame);
    return this.writeReturns;
  }
  end() {
    this.ended = true;
  }
  destroy() {
    this.destroyed = true;
    this.emit("close");
  }
}

const USER = { id: "u1", role: "user" };
const ADMIN = { id: "a1", role: "admin" };

function pusher(opts) {
  return createPusher({ sanitize: (t) => t, keepAliveMs: 0, ...(opts || {}) });
}

async function run() {
  ok("sanitize is required (fail-closed, no unmasked pusher)", (() => {
    try {
      createPusher({});
      return false;
    } catch (e) {
      return /sanitize is required/.test(e.message);
    }
  })());

  const p = pusher();
  const res = new FakeRes();
  const sub = p.subscribe(res, { user: USER });
  ok("subscribe ok", sub.ok === true && typeof sub.id === "string");
  check("subscriber count is 1", p.subscriberCount(), 1);
  check("SSE headers are event-stream", res.head, {
    status: 200,
    headers: {
      "content-type": "text/event-stream",
      "cache-control": "no-cache",
      connection: "keep-alive",
      "x-accel-buffering": "no",
    },
  });
  ok("first frame is the subscribed event", res.frames.length === 1 && res.frames[0].indexOf("event: subscribed") === 0);
  ok("subscribed frame names the channel", res.frames[0].indexOf(MISSION_CHANNEL) !== -1);

  ok("no user, no subscribe", p.subscribe(new FakeRes(), {}).reason === "user-required");
  ok("user without id, no subscribe", p.subscribe(new FakeRes(), { user: { role: "user" } }).reason === "user-required");
  ok("unknown channel refused", p.subscribe(new FakeRes(), { user: USER, channel: "nope" }).reason === "unknown-channel");
  ok("admin can subscribe too", p.subscribe(new FakeRes(), { user: ADMIN }).ok === true);
  check("subscriber count is 2", p.subscriberCount(), 2);

  const r = await p.triggerPusherEvent(MISSION_CHANNEL, EVENTS.LOG, { type: "t", message: "m" });
  check("trigger delivers to both subscribers", r, {
    success: true,
    delivered: 2,
    dropped: 0,
    channel: MISSION_CHANNEL,
    event: EVENTS.LOG,
  });
  ok("log frame carries the event name", res.frames[1].indexOf("event: mission-log") === 0);
  const logData = JSON.parse(res.frames[1].split("data: ")[1]);
  check("log payload shape", { type: logData.type, message: logData.message }, { type: "t", message: "m" });
  ok("unknown channel trigger refused", (await p.triggerPusherEvent("nope", "x", {})).reason === "unknown-channel");
  ok("empty event refused", (await p.triggerPusherEvent(MISSION_CHANNEL, "", {})).reason === "event-required");
  ok("circular data never throws", (await p.triggerPusherEvent(MISSION_CHANNEL, "x", (() => {
    const c = {};
    c.self = c;
    return c;
  })())).reason === "unserializable");

  // The four mission helpers — same names and payloads as the old code.
  const p2 = pusher();
  const res2 = new FakeRes();
  p2.subscribe(res2, { user: USER });
  await p2.pushLog("phase", "phase1 done");
  await p2.pushAgentStatus("code-guru", "working");
  await p2.pushOutput("final answer");
  await p2.pushDone({ callsUsed: 3, maxCalls: 5 });
  const events2 = res2.frames.slice(1).map((f) => f.split("\n")[0]);
  check("helpers send the four mission events in order", events2, [
    "event: mission-log",
    "event: agent-status",
    "event: mission-output",
    "event: mission-done",
  ]);
  const doneData = JSON.parse(res2.frames[4].split("data: ")[1]);
  check("pushDone payload carries the stats", doneData.stats, { callsUsed: 3, maxCalls: 5 });
  const statusData = JSON.parse(res2.frames[2].split("data: ")[1]);
  check("pushAgentStatus payload carries agent + status", { agent: statusData.agent, status: statusData.status }, { agent: "code-guru", status: "working" });
  ok("pushLog payload carries an ISO time", /^\d{4}-\d{2}-\d{2}T/.test(JSON.parse(res2.frames[1].split("data: ")[1]).time));

  // Masking: a real model name inside a pushed payload is replaced by
  // its alias before the frame is written — same rule as chat answers.
  const masked = createPusher({
    sanitize: (t) => String(t).split("REAL-MODEL-X").join("alias-x"),
    keepAliveMs: 0,
  });
  const res3 = new FakeRes();
  masked.subscribe(res3, { user: USER });
  await masked.pushOutput("the model REAL-MODEL-X said so");
  ok("real model name never reaches a pushed frame", res3.frames[1].indexOf("REAL-MODEL-X") === -1);
  ok("pushed frame carries the alias instead", res3.frames[1].indexOf("alias-x") !== -1);

  // Caps: the (maxSubscribers + 1)th subscribe is refused, never queued.
  const capped = pusher({ maxSubscribers: 2 });
  capped.subscribe(new FakeRes(), { user: USER });
  capped.subscribe(new FakeRes(), { user: USER });
  check("third subscriber refused when full", capped.subscribe(new FakeRes(), { user: USER }).reason, "too-many-subscribers");
  check("count stays at the cap", capped.subscriberCount(), 2);

  // Queue bound: a client that never drains accumulates at most
  // maxQueue pending frames, then the next event drops it.
  const slow = pusher({ maxQueue: 2 });
  const slowRes = new FakeRes();
  slowRes.writeReturns = false; // kernel buffer full, every write
  slow.subscribe(slowRes, { user: USER });
  const d1 = await slow.triggerPusherEvent(MISSION_CHANNEL, "e1", {});
  check("first slow event still delivered (buffered)", d1.delivered, 1);
  const d2 = await slow.triggerPusherEvent(MISSION_CHANNEL, "e2", {});
  check("second slow event drops the subscriber", d2, {
    success: true,
    delivered: 0,
    dropped: 1,
    channel: MISSION_CHANNEL,
    event: "e2",
  });
  check("dropped subscriber is gone", slow.subscriberCount(), 0);
  ok("dropped subscriber socket destroyed", slowRes.destroyed === true);
  check("drop is counted in describe", slow.describe().dropped, 1);

  // A write that throws (dead socket) drops the subscriber too —
  // and the trigger still returns, never throws.
  const dead = pusher();
  const deadRes = new FakeRes();
  deadRes.writeThrows = true;
  // The subscribed frame itself throws, so subscribe refuses cleanly.
  check("subscribe to a dead socket refuses", dead.subscribe(deadRes, { user: USER }).reason, "write-failed");
  const dead2 = pusher();
  const deadRes2 = new FakeRes();
  dead2.subscribe(deadRes2, { user: USER });
  deadRes2.writeThrows = true; // dies after subscribing
  const dd = await dead2.triggerPusherEvent(MISSION_CHANNEL, "e", {});
  check("throwing write drops the subscriber", dd.dropped, 1);
  check("dead subscriber is gone", dead2.subscriberCount(), 0);

  // Disconnect cleanup: the subscriber is removed the moment its
  // response closes — no leaked socket, no leaked subscriber.
  const p3 = pusher();
  const res4 = new FakeRes();
  const s4 = p3.subscribe(res4, { user: USER });
  check("unsubscribe removes", p3.unsubscribe(s4.id), true);
  check("unsubscribe twice is false", p3.unsubscribe(s4.id), false);
  const s5 = p3.subscribe(new FakeRes(), { user: USER });
  check("count is 1 after re-subscribe", p3.subscriberCount(), 1);
  const res5 = new FakeRes();
  const s6 = p3.subscribe(res5, { user: USER });
  check("count is 2 with two subscribers", p3.subscriberCount(), 2);
  res5.emit("close");
  check("close removes the subscriber", p3.subscriberCount(), 1);
  check("unsubscribe of the closed id is false", p3.unsubscribe(s6.id), false);
  check("the other subscriber is still there", p3.unsubscribe(s5.id), true);

  const d = p.describe();
  check("describe shape (no user ids leak)", Object.keys(d).sort(), ["channel", "delivered", "dropped", "events", "keepAliveMs", "maxQueue", "maxSubscribers", "subscribers"]);
  check("describe counts", { subscribers: d.subscribers, delivered: d.delivered, events: d.events }, { subscribers: 2, delivered: 2, events: 1 });
  check("describe keepalive is off in this test pusher", d.keepAliveMs, 0);
  check("describe keepalive is 30s by default", createPusher({ sanitize: (t) => t }).describe().keepAliveMs, 30000);
  check("describe keeps a custom keepalive", pusher({ keepAliveMs: 5000 }).describe().keepAliveMs, 5000);

  // closeAll ends every open response and empties the registry.
  const p4 = pusher();
  const rA = new FakeRes();
  const rB = new FakeRes();
  p4.subscribe(rA, { user: USER });
  p4.subscribe(rB, { user: USER });
  p4.closeAll();
  check("closeAll empties the registry", p4.subscriberCount(), 0);
  ok("closeAll ends both responses", rA.ended === true && rB.ended === true);

  console.log("\npassed=" + passed + " failed=" + failed);
  if (failed) process.exitCode = 1;
}

run().catch((e) => {
  console.error("FATAL", e && e.stack ? e.stack : e);
  process.exitCode = 1;
});
