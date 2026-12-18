// In-house SSE pusher (Phase AF, P2 gap #72) — the local equivalent of
// the old Pusher.com client.
//
// The old code (zombiebd-copy/api.js:5439 triggerPusherEvent plus
// pushLog/pushAgentStatus/pushOutput/pushDone) signed an HMAC request to
// api-<cluster>.pusher.com with PUSHER_APP_ID/KEY/SECRET from the env.
// That integration is deliberately NOT copied: no third-party account,
// no secret, no outbound call, no dependency. Events are delivered
// here, over SSE, to authenticated subscribers of the same channel.
// Same five function names, same payload shapes, same channel
// ("mission-barisal") and event names — only the transport changed.
//
// Rules, enforced here (not per caller):
//   - Authenticated targets only. subscribe() requires a user with an
//     id (the HTTP route already 401s without auth); there is no
//     anonymous subscriber, and a push never goes to anyone who did
//     not explicitly subscribe to the channel.
//   - Masked payloads. A sanitize function is REQUIRED at construction
//     (the same sanitizeAnswer the chat path uses): the pushed JSON is
//     run through it, so a real model name can never leave inside a
//     mission log or output. No sanitize, no pusher — fail-closed.
//   - Bounded. A slow client that never reads accumulates at most
//     maxQueue pending frames; the next event drops it (its socket is
//     destroyed, the drop is counted and logged server-side) instead
//     of growing memory or blocking the server. The subscriber count
//     itself is capped; the (maxSubscribers + 1)th subscribe is
//     refused with "too-many-subscribers", never queued.
//   - Cleanup on disconnect. A subscriber is removed the moment its
//     response closes (the Phase AE WS socket-leak fix is the warning
//     here: a leaked subscriber is a leaked socket). The keepalive
//     interval is cleared with it and unref'd, so it never holds the
//     process open.
"use strict";

const MISSION_CHANNEL = "mission-barisal";

const EVENTS = Object.freeze({
  LOG: "mission-log",
  AGENT_STATUS: "agent-status",
  OUTPUT: "mission-output",
  DONE: "mission-done",
});

const SSE_HEADERS = Object.freeze({
  "content-type": "text/event-stream",
  "cache-control": "no-cache",
  connection: "keep-alive",
  "x-accel-buffering": "no",
});

const KEEPALIVE_MS = 30000;

function positiveInt(value, fallback) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : fallback;
}

function createPusher(opts) {
  const o = opts || {};
  if (typeof o.sanitize !== "function") throw new Error("sanitize is required");
  const sanitize = o.sanitize;
  const maxSubscribers = positiveInt(o.maxSubscribers, 100);
  const maxQueue = positiveInt(o.maxQueue, 50);
  const keepAliveMs = o.keepAliveMs === 0 ? 0 : positiveInt(o.keepAliveMs, KEEPALIVE_MS);
  const now = typeof o.now === "function" ? o.now : () => Date.now();

  const subscribers = new Map();
  let seq = 0;
  let delivered = 0;
  let dropped = 0;
  let events = 0;

  function drop(sub, reason) {
    if (!subscribers.has(sub.id)) return;
    subscribers.delete(sub.id);
    if (sub.keepAlive) {
      try {
        clearInterval(sub.keepAlive);
      } catch (_) {}
    }
    dropped += 1;
    console.warn("[PUSHER] dropped subscriber " + sub.id + " (" + reason + ")");
    try {
      if (sub.res && typeof sub.res.destroy === "function") sub.res.destroy();
    } catch (_) {}
  }

  function remove(sub) {
    if (!subscribers.has(sub.id)) return;
    subscribers.delete(sub.id);
    if (sub.keepAlive) {
      try {
        clearInterval(sub.keepAlive);
      } catch (_) {}
    }
  }

  // Register an authenticated SSE response for one channel. Validates
  // everything before touching res, so a refusal is a plain return
  // value and the caller can still answer with JSON. Returns
  // {ok:true, id} or {ok:false, reason}.
  function subscribe(res, opts) {
    const so = opts || {};
    if (!so.user || (typeof so.user.id !== "string" && typeof so.user.id !== "number")) {
      return { ok: false, reason: "user-required" };
    }
    const channel = typeof so.channel === "string" && so.channel ? so.channel : MISSION_CHANNEL;
    if (channel !== MISSION_CHANNEL) return { ok: false, reason: "unknown-channel" };
    if (!res || typeof res.write !== "function" || typeof res.once !== "function") {
      return { ok: false, reason: "bad-response" };
    }
    if (subscribers.size >= maxSubscribers) return { ok: false, reason: "too-many-subscribers" };
    const id = "sub_" + ++seq;
    const sub = {
      id,
      channel,
      userId: so.user.id,
      res,
      pending: 0,
      connectedAt: now(),
      keepAlive: null,
    };
    subscribers.set(id, sub);
    try {
      if (typeof res.writeHead === "function") res.writeHead(200, SSE_HEADERS);
      res.write("event: subscribed\ndata: " + JSON.stringify({ channel, subscriber: id }) + "\n\n");
    } catch (_) {
      remove(sub);
      return { ok: false, reason: "write-failed" };
    }
    // The old SSE map sent a keepalive comment every 30s so proxies
    // would not close an idle stream; same here. unref'd so it never
    // holds the process open, cleared the moment the socket closes.
    if (keepAliveMs > 0) {
      try {
        sub.keepAlive = setInterval(() => {
          try {
            res.write(": ping\n\n");
          } catch (_) {
            remove(sub);
          }
        }, keepAliveMs);
        if (sub.keepAlive && typeof sub.keepAlive.unref === "function") sub.keepAlive.unref();
      } catch (_) {
        sub.keepAlive = null;
      }
    }
    try {
      res.once("close", () => remove(sub));
    } catch (_) {}
    return { ok: true, id };
  }

  function unsubscribe(id) {
    const sub = subscribers.get(id);
    if (!sub) return false;
    remove(sub);
    return true;
  }

  // Deliver one event to every subscriber of the channel. Never throws:
  // a bad payload, a broken socket or a full queue is a returned
  // reason, never a crash in the caller (mission runs must not die
  // because a push failed). The payload JSON is sanitized before it is
  // written, so real model names are replaced by aliases inside the
  // pushed text — same masking as the chat answers.
  async function triggerPusherEvent(channel, eventName, data) {
    try {
      if (typeof channel !== "string" || !channel) return { success: false, reason: "channel-required" };
      if (typeof eventName !== "string" || !eventName) return { success: false, reason: "event-required" };
      if (channel !== MISSION_CHANNEL) return { success: false, reason: "unknown-channel" };
      let safe;
      try {
        safe = sanitize(JSON.stringify(data === undefined ? {} : data));
      } catch (_) {
        return { success: false, reason: "unserializable" };
      }
      const frame = "event: " + eventName + "\ndata: " + safe + "\n\n";
      let sent = 0;
      let lost = 0;
      for (const sub of Array.from(subscribers.values())) {
        if (sub.channel !== channel) continue;
        if (sub.pending >= maxQueue) {
          drop(sub, "queue-full");
          lost += 1;
          continue;
        }
        let ok = true;
        let buffered = false;
        try {
          buffered = sub.res.write(frame) === false;
        } catch (_) {
          ok = false;
        }
        if (!ok) {
          // The socket is dead — the frame never went out. Drop the
          // subscriber instead of counting a phantom pending write.
          drop(sub, "write-failed");
          lost += 1;
          continue;
        }
        if (buffered) {
          // The kernel buffer is full: the frame is queued, so count
          // it as pending and release it on drain. A slow reader is
          // bounded — the next event past maxQueue drops it.
          sub.pending += 1;
          try {
            sub.res.once("drain", () => {
              sub.pending = Math.max(0, sub.pending - 1);
            });
          } catch (_) {}
          if (sub.pending >= maxQueue) {
            drop(sub, "queue-full");
            lost += 1;
            continue;
          }
        }
        sent += 1;
      }
      delivered += sent;
      events += 1;
      return { success: true, delivered: sent, dropped: lost, channel, event: eventName };
    } catch (_) {
      return { success: false, reason: "push-failed" };
    }
  }

  // The four mission helpers — same names, same payloads as the old
  // code (channel "mission-barisal", ISO time). No subscribers is not
  // a failure: the mission still ran, nobody was listening.
  async function pushLog(type, message) {
    return triggerPusherEvent(MISSION_CHANNEL, EVENTS.LOG, {
      type,
      message,
      time: new Date().toISOString(),
    });
  }

  async function pushAgentStatus(agentId, status) {
    return triggerPusherEvent(MISSION_CHANNEL, EVENTS.AGENT_STATUS, {
      agent: agentId,
      status,
      time: new Date().toISOString(),
    });
  }

  async function pushOutput(output) {
    return triggerPusherEvent(MISSION_CHANNEL, EVENTS.OUTPUT, {
      output,
      time: new Date().toISOString(),
    });
  }

  async function pushDone(stats) {
    return triggerPusherEvent(MISSION_CHANNEL, EVENTS.DONE, {
      stats,
      time: new Date().toISOString(),
    });
  }

  function describe() {
    return {
      channel: MISSION_CHANNEL,
      subscribers: subscribers.size,
      maxSubscribers,
      maxQueue,
      keepAliveMs,
      delivered,
      dropped,
      events,
    };
  }

  function closeAll() {
    for (const sub of Array.from(subscribers.values())) {
      remove(sub);
      try {
        if (sub.res && typeof sub.res.end === "function") sub.res.end();
      } catch (_) {}
    }
  }

  return {
    MISSION_CHANNEL,
    EVENTS,
    maxSubscribers,
    maxQueue,
    subscribe,
    unsubscribe,
    triggerPusherEvent,
    pushLog,
    pushAgentStatus,
    pushOutput,
    pushDone,
    describe,
    subscriberCount() {
      return subscribers.size;
    },
    closeAll,
  };
}

module.exports = { createPusher, MISSION_CHANNEL, EVENTS, SSE_HEADERS };
