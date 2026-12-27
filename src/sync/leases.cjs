"use strict";

// INV-4 (M3): 60-second grace after leaving a live tab so switching tabs never drops sync protection after 5 s.
const POST_LIVE_GRACE_MS = 60_000;

function createFileLeaseManager({ liveGraceMs = POST_LIVE_GRACE_MS, now = () => Date.now() } = {}) {
  const leases = new Map();
  const liveClosedAt = new Map();
  const unflushedKeys = new Set();
  const singleFlight = new Map();

  function normKey(key) {
    return typeof key === "string" ? key.normalize("NFC").toLowerCase() : "";
  }

  function setUnflushed(key, isUnflushed) {
    const k = normKey(key);
    if (!k) return;
    if (isUnflushed) unflushedKeys.add(k);
    else unflushedKeys.delete(k);
  }

  function isUnflushed(key) {
    const k = normKey(key);
    return Boolean(k && unflushedKeys.has(k));
  }

  function isLiveProtected(key) {
    const k = normKey(key);
    if (!k) return false;
    if (unflushedKeys.has(k)) return true;
    const current = leases.get(k);
    if (current && current.owner === "live") return true;
    const closedTs = liveClosedAt.get(k);
    if (closedTs == null) return false;
    if (now() - closedTs < liveGraceMs) return true;
    liveClosedAt.delete(k);
    return false;
  }

  function getOwner(key) {
    const k = normKey(key);
    return k ? (leases.get(k)?.owner || null) : null;
  }

  function acquire(key, owner = "bg-sync") {
    const k = normKey(key);
    if (!k) return false;
    const current = leases.get(k);
    if (owner === "live") {
      liveClosedAt.delete(k);
      if (current && current.owner !== "live") {
        // Live Edit preempts background sync ownership on the actively edited file.
        const prevWaiters = current.waiters;
        leases.set(k, { owner: "live", acquiredAt: now(), waiters: prevWaiters });
        return true;
      }
      if (!current) leases.set(k, { owner: "live", acquiredAt: now(), waiters: new Set() });
      return true;
    }
    if (owner === "bg-sync") {
      if (isLiveProtected(k)) return false;
      if (current && current.owner !== "bg-sync") return false;
      if (!current) leases.set(k, { owner: "bg-sync", acquiredAt: now(), waiters: new Set() });
      return true;
    }
    // owner === "teleport" (or other interactive owner)
    if (current && current.owner !== owner) return false;
    if (!current) leases.set(k, { owner, acquiredAt: now(), waiters: new Set() });
    return true;
  }

  function release(key, owner) {
    const k = normKey(key);
    if (!k) return;
    const current = leases.get(k);
    if (!current) return;
    if (owner && current.owner !== owner) return;
    leases.delete(k);
    for (const resolve of [...current.waiters]) {
      try { resolve(true); } catch {}
    }
    current.waiters.clear();
  }

  function markLiveClosed(key) {
    const k = normKey(key);
    if (!k) return;
    liveClosedAt.set(k, now());
    release(k, "live");
  }

  function waitForRelease(key, timeoutMs = 4_000) {
    const k = normKey(key);
    if (!k) return Promise.resolve(true);
    const current = leases.get(k);
    if (!current) return Promise.resolve(true);
    return new Promise((resolve) => {
      let done = false;
      const finish = (released) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        current.waiters.delete(onRelease);
        resolve(released);
      };
      const onRelease = () => finish(true);
      current.waiters.add(onRelease);
      const timer = setTimeout(() => finish(false), Math.max(0, timeoutMs));
    });
  }

  function joinSingleFlight(key, asyncFn) {
    const k = normKey(key);
    if (!k || typeof asyncFn !== "function") return Promise.resolve(typeof asyncFn === "function" ? asyncFn() : undefined);
    const existing = singleFlight.get(k);
    if (existing) return existing;
    const job = Promise.resolve().then(() => asyncFn()).finally(() => {
      if (singleFlight.get(k) === job) singleFlight.delete(k);
    });
    singleFlight.set(k, job);
    return job;
  }

  function snapshot() {
    const active = [];
    for (const [key, entry] of leases.entries()) {
      active.push({ key, owner: entry.owner, acquiredAt: entry.acquiredAt });
    }
    const grace = [];
    const ts = now();
    for (const [key, closedAt] of liveClosedAt.entries()) {
      if (ts - closedAt < liveGraceMs) grace.push({ key, remainingMs: liveGraceMs - (ts - closedAt) });
    }
    return { active, grace };
  }

  return {
    acquire,
    release,
    markLiveClosed,
    setUnflushed,
    isUnflushed,
    isLiveProtected,
    getOwner,
    waitForRelease,
    joinSingleFlight,
    snapshot,
  };
}

function createProgressTracker({ total = 0, phase = "drive", onProgress = null, throttleMs = 150, now = () => Date.now() } = {}) {
  let currentPhase = String(phase || "drive");
  let currentTotal = Math.max(0, Math.floor(Number(total) || 0));
  let completed = 0;
  let activePath = null;
  let status = "";
  let lastEmitAt = 0;
  let trailingTimer = null;

  function getState() {
    const clampedCompleted = Math.max(0, Math.min(completed, currentTotal));
    const ratio = currentTotal > 0 ? Math.min(1, clampedCompleted / currentTotal) : 0;
    return {
      phase: currentPhase,
      completed: clampedCompleted,
      total: currentTotal,
      ratio,
      activePath,
      status,
    };
  }

  function emitNow() {
    if (trailingTimer !== null) {
      clearTimeout(trailingTimer);
      trailingTimer = null;
    }
    lastEmitAt = now();
    if (typeof onProgress === "function") {
      try { onProgress(getState()); } catch {}
    }
  }

  function scheduleEmit(immediate = false) {
    if (typeof onProgress !== "function") return;
    if (immediate || throttleMs <= 0) {
      emitNow();
      return;
    }
    const elapsed = now() - lastEmitAt;
    if (elapsed >= throttleMs) {
      emitNow();
      return;
    }
    if (trailingTimer === null) {
      trailingTimer = setTimeout(() => {
        trailingTimer = null;
        emitNow();
      }, Math.max(10, throttleMs - elapsed));
    }
  }

  function setPhase(nextPhase, nextTotal) {
    currentPhase = String(nextPhase || "drive");
    completed = 0;
    if (nextTotal !== undefined) {
      currentTotal = Math.max(0, Math.floor(Number(nextTotal) || 0));
    }
    activePath = null;
    status = "";
    scheduleEmit(true);
  }

  function setTotal(nextTotal) {
    const parsed = Math.max(0, Math.floor(Number(nextTotal) || 0));
    currentTotal = Math.max(completed, parsed);
    scheduleEmit(false);
  }

  function step(path = null, nextStatus = "") {
    if (path !== undefined) activePath = path || null;
    if (nextStatus !== undefined) status = String(nextStatus || "");
    scheduleEmit(false);
  }

  function settle(path = null, nextStatus = "") {
    if (completed < currentTotal) completed++;
    if (path !== undefined) activePath = path || null;
    if (nextStatus !== undefined) status = String(nextStatus || "");
    scheduleEmit(completed >= currentTotal);
  }

  function flush() {
    emitNow();
  }

  return {
    setPhase,
    setTotal,
    step,
    settle,
    flush,
    getState,
  };
}

module.exports = {
  POST_LIVE_GRACE_MS,
  createFileLeaseManager,
  createProgressTracker,
};
