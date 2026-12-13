"use strict";

const ID_RE = /^[A-Za-z0-9_-]{3,200}$/;
const ROOT_LIMIT = 5000;
const RETRYABLE_HTTP_STATUS = new Set([429, 502, 503, 504]);
const RETRYABLE_CODES = new Set(["TIMEOUT", "RATE_LIMIT", "SYNC_UNAVAILABLE", "UPSTREAM_ERROR"]);
const TRUNCATION_REASONS = new Set([
  "MAX_ITEMS",
  "MAX_FOLDERS",
  "MAX_PAGES",
  "MAX_REQUESTS",
  "MAX_DEPTH",
  "INCOMPLETE_SEARCH",
  "INACCESSIBLE_FOLDER",
]);

const SYNC_ERROR_MESSAGES = Object.freeze({
  AUTH_REQUIRED: "Потрібна авторизація FlightClub.",
  ACCESS_DENIED: "Немає доступу до цього файлу у FlightClub Vault.",
  SYNC_CANCELLED: "Синхронізацію зупинено.",
  TIMEOUT: "Запит до сервера синхронізації перевищив час очікування.",
  RATE_LIMIT: "Сервер тимчасово обмежив частоту запитів.",
  ROOT_BINDING_CHANGED: "Корінь Vault оновився — перезапустіть синхронізацію.",
  REVISION_CONFLICT: "Файл змінився під час синхронізації.",
  CONTENT_MISMATCH: "Контрольна сума файла не збігається.",
  CONTENT_LIMIT: "Файл перевищує ліміт 8 МіБ і тимчасово поміщений у карантин синхронізації.",
  INDEX_OR_ACCESS: "Список файлів Drive порожній через обмеження доступу або індексу.",
  SYNC_UNAVAILABLE: "Сервер синхронізації тимчасово недоступний.",
  WRITE_RESULT_UNKNOWN: "Не вдалося підтвердити збереження на Drive — перевіряємо стан.",
});

function syncError(code, customMessage) {
  const normalized = String(code || "SYNC_UNAVAILABLE");
  const err = new Error(customMessage || SYNC_ERROR_MESSAGES[normalized] || `Помилка синхронізації (${normalized}).`);
  err.code = normalized;
  return err;
}

// WebView-safe RFC 4122 v4 UUID generator using getRandomValues (compatible with older iOS/Android WebViews).
function safeRandomUuid() {
  const bytes = new Uint8Array(16);
  let filled = false;
  try {
    if (typeof crypto !== "undefined" && typeof crypto.getRandomValues === "function") {
      crypto.getRandomValues(bytes);
      filled = true;
    }
  } catch {}
  if (!filled) {
    for (let i = 0; i < 16; i++) bytes[i] = Math.floor(Math.random() * 256);
  }
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

function createCancelToken() {
  const runId = safeRandomUuid();
  let isCancelled = false;
  let cancelReason = null;
  const listeners = new Set();

  const token = {
    runId,
    get cancelled() {
      return isCancelled;
    },
    get reason() {
      return cancelReason;
    },
    cancel(reason = "USER_CANCELLED") {
      if (isCancelled) return;
      isCancelled = true;
      cancelReason = String(reason || "USER_CANCELLED");
      for (const fn of [...listeners]) {
        try { fn(cancelReason); } catch {}
      }
      listeners.clear();
    },
    onCancel(fn) {
      if (typeof fn !== "function") return () => {};
      if (isCancelled) {
        try { fn(cancelReason); } catch {}
        return () => {};
      }
      listeners.add(fn);
      return () => { listeners.delete(fn); };
    },
    throwIfCancelled() {
      if (isCancelled) throw syncError("SYNC_CANCELLED");
    },
    race(promise, timeoutMs = 0, label = "") {
      if (isCancelled) {
        Promise.resolve(promise).catch(() => {});
        return Promise.reject(syncError("SYNC_CANCELLED"));
      }
      return new Promise((resolve, reject) => {
        let settled = false;
        let timer = null;
        const cleanup = () => {
          if (timer !== null) {
            clearTimeout(timer);
            timer = null;
          }
          offCancel();
        };
        const finishResolve = (val) => {
          if (settled) return;
          settled = true;
          cleanup();
          resolve(val);
        };
        const finishReject = (err) => {
          if (settled) return;
          settled = true;
          cleanup();
          reject(err);
        };
        const offCancel = token.onCancel(() => {
          finishReject(syncError("SYNC_CANCELLED"));
        });
        if (Number.isFinite(timeoutMs) && timeoutMs > 0) {
          timer = setTimeout(() => {
            finishReject(syncError("TIMEOUT", label ? `Таймаут запиту (${label}).` : undefined));
          }, timeoutMs);
        }
        Promise.resolve(promise).then(finishResolve, finishReject);
      });
    },
  };
  return token;
}

function isTreeTruncated(tree) {
  if (!tree || typeof tree !== "object") return true;
  if (typeof tree.truncated === "boolean") return tree.truncated;
  if (Array.isArray(tree.reasons)) {
    if (tree.reasons.some((r) => TRUNCATION_REASONS.has(r))) return true;
    if (tree.reasons.length > 0 && tree.reasons.every((r) => r === "POLICY_EXCLUDED" || r === "IGNORED_PATH")) {
      return false;
    }
  }
  return !tree.complete;
}

function sleepInterruptible(ms, cancelToken) {
  if (!Number.isFinite(ms) || ms <= 0) return Promise.resolve();
  return new Promise((resolve, reject) => {
    if (cancelToken?.cancelled) {
      reject(syncError("SYNC_CANCELLED"));
      return;
    }
    let off = () => {};
    const timer = setTimeout(() => {
      off();
      resolve();
    }, ms);
    if (cancelToken && typeof cancelToken.onCancel === "function") {
      off = cancelToken.onCancel(() => {
        clearTimeout(timer);
        reject(syncError("SYNC_CANCELLED"));
      });
    }
  });
}

function createTransport({
  requestUrl,
  origin,
  getIdentity,
  defaultTimeoutMs = 20_000,
  mediaTimeoutMs = 35_000,
  priorityTimeoutMs = 12_000,
  quarantineCooldownMs = 300_000,
  contentLimitCooldownMs = 3_600_000,
  maxFailuresBeforeQuarantine = 2,
  now = () => Date.now(),
} = {}) {
  const inflightManifest = new Map();
  const quarantine = new Map();

  function sameIdentity(identity) {
    const current = typeof getIdentity === "function" ? getIdentity() : null;
    if (!current || !identity || current.token !== identity.token || current.userId !== identity.userId) {
      throw syncError("AUTH_REQUIRED");
    }
  }

  async function callOnce(identity, params, data, {
    channel = "drive-device-v1",
    extraHeaders = {},
    timeoutMs,
    cancelToken = null,
    priority = false,
  } = {}) {
    sameIdentity(identity);
    cancelToken?.throwIfCancelled?.();
    const search = new URLSearchParams({ obsidian: channel, ...(params || {}) });
    const deadline = Number.isFinite(timeoutMs) && timeoutMs > 0
      ? timeoutMs
      : priority
        ? priorityTimeoutMs
        : (params && params.file) || data
          ? mediaTimeoutMs
          : defaultTimeoutMs;
    const reqPromise = requestUrl({
      url: origin + "/m/obsidian-sync?" + search,
      method: data ? "POST" : "GET",
      throw: false,
      headers: {
        Authorization: "Bearer " + identity.token,
        ...(data ? { "Content-Type": "application/json" } : {}),
        ...(extraHeaders || {}),
      },
      ...(data ? { body: JSON.stringify(data) } : {}),
    });
    const activeToken = cancelToken || createCancelToken();
    const response = await activeToken.race(reqPromise, deadline, channel);
    sameIdentity(identity);
    cancelToken?.throwIfCancelled?.();
    let payload;
    try { payload = response.json; } catch {
      const err = syncError(response?.status === 413 ? "CONTENT_LIMIT" : "SYNC_UNAVAILABLE");
      err.httpStatus = response?.status || 0;
      throw err;
    }
    if (response.status !== 200 || payload?.ok !== true) {
      const code = payload?.code || payload?.error?.code || (response.status === 413 ? "CONTENT_LIMIT" : response.status === 429 ? "RATE_LIMIT" : "SYNC_UNAVAILABLE");
      const err = syncError(code, payload?.error?.message || payload?.message);
      err.httpStatus = response.status;
      throw err;
    }
    return payload;
  }

  async function call(identity, params, data, opts = {}) {
    const retries = Number.isInteger(opts?.retries) ? Math.max(0, Math.min(3, opts.retries)) : (data ? 0 : 1);
    let attempt = 0;
    while (true) {
      try {
        return await callOnce(identity, params, data, opts);
      } catch (err) {
        const retryable = (RETRYABLE_CODES.has(err?.code) || RETRYABLE_HTTP_STATUS.has(err?.httpStatus)) &&
          err?.code !== "SYNC_CANCELLED" &&
          err?.code !== "AUTH_REQUIRED" &&
          err?.code !== "CONTENT_LIMIT" &&
          err?.httpStatus !== 413;
        if (!retryable || attempt >= retries) throw err;
        attempt++;
        const backoff = Math.min(4_000, 350 * Math.pow(2, attempt - 1)) + Math.floor(Math.random() * 120);
        await sleepInterruptible(backoff, opts?.cancelToken || null);
      }
    }
  }

  async function runManifestFetch(identity, { shouldContinue = () => true, cancelToken = null, priority = false, timeoutMs } = {}) {
    const checkContinue = () => {
      if (cancelToken?.cancelled) throw syncError("SYNC_CANCELLED");
      if (!shouldContinue()) throw syncError("SYNC_CANCELLED");
    };
    checkContinue();
    const callOpts = { cancelToken, priority, timeoutMs: timeoutMs || (priority ? priorityTimeoutMs : defaultTimeoutMs) };
    const initial = await call(identity, {}, null, callOpts);
    checkContinue();
    if (!Array.isArray(initial.tree?.items) || !ID_RE.test(initial.rootId) || !initial.bindingRevision) {
      throw syncError("SYNC_UNAVAILABLE");
    }
    if (!initial.tree.items.length && initial.tree.policyExcluded > 0 && !initial.volunteerScoped) {
      throw syncError("INDEX_OR_ACCESS");
    }
    if (!isTreeTruncated(initial.tree) || initial.volunteerScoped) {
      return { ...initial, files: initial.tree.items, partial: false };
    }
    const files = [];
    const seenIds = new Set();
    const folders = [initial.rootId];
    const visited = new Set();
    let partial = false;
    for (const item of initial.tree.items) {
      if (files.length >= ROOT_LIMIT) { partial = true; break; }
      if (item?.id && !seenIds.has(item.id)) {
        seenIds.add(item.id);
        files.push(item);
        if (item.kind === "folder" && ID_RE.test(item.id)) folders.push(item.id);
      }
    }
    for (let index = 0; index < folders.length && files.length < ROOT_LIMIT; index++) {
      checkContinue();
      const folder = folders[index];
      if (visited.has(folder)) continue;
      visited.add(folder);
      const page = await call(identity, { folder, revision: initial.bindingRevision }, null, callOpts);
      checkContinue();
      if (page.rootId !== initial.rootId || !Array.isArray(page.tree?.items)) throw syncError("ROOT_BINDING_CHANGED");
      partial = partial || isTreeTruncated(page.tree);
      for (const item of page.tree.items) {
        if (files.length >= ROOT_LIMIT) { partial = true; break; }
        if (item?.id && !seenIds.has(item.id)) {
          seenIds.add(item.id);
          files.push(item);
          if (item.kind === "folder" && ID_RE.test(item.id)) folders.push(item.id);
        }
      }
    }
    return { ...initial, files, partial: partial || files.length >= ROOT_LIMIT };
  }

  async function manifest(identity, { shouldContinue = () => true, cancelToken = null, priority = false, timeoutMs } = {}) {
    if (cancelToken?.cancelled || !shouldContinue()) throw syncError("SYNC_CANCELLED");
    // Lane 0 (priority / Teleport) NEVER waits behind a background inflight manifest!
    if (priority) {
      return runManifestFetch(identity, { shouldContinue, cancelToken, priority: true, timeoutMs });
    }
    const inflightKey = `${identity.userId}:${identity.token}`;
    const existing = inflightManifest.get(inflightKey);
    if (existing) {
      existing.waiters++;
      const sharedRes = cancelToken
        ? await cancelToken.race(existing.promise, timeoutMs || defaultTimeoutMs, "manifest")
        : await existing.promise;
      if (cancelToken?.cancelled || !shouldContinue()) throw syncError("SYNC_CANCELLED");
      return sharedRes;
    }
    const state = { waiters: 1, promise: null };
    const sharedContinue = () => (state.waiters > 1 ? true : shouldContinue());
    const run = runManifestFetch(identity, {
      shouldContinue: sharedContinue,
      cancelToken: state.waiters > 1 ? null : cancelToken,
      priority: false,
      timeoutMs,
    });
    state.promise = run;
    inflightManifest.set(inflightKey, state);
    try {
      const result = cancelToken ? await cancelToken.race(run, timeoutMs || defaultTimeoutMs, "manifest") : await run;
      if (cancelToken?.cancelled || !shouldContinue()) throw syncError("SYNC_CANCELLED");
      return result;
    } finally {
      if (inflightManifest.get(inflightKey) === state) inflightManifest.delete(inflightKey);
    }
  }

  function recordFailure(fileKey, err, { permanent = false, cooldownMs } = {}) {
    if (!fileKey) return null;
    const prev = quarantine.get(fileKey);
    const failures = (prev?.failures || 0) + 1;
    const isContentLimit = err?.code === "CONTENT_LIMIT" || err?.httpStatus === 413;
    const reason = isContentLimit ? "CONTENT_LIMIT" : String(err?.code || err?.message || "sync_failed").slice(0, 120);
    const isTripped = permanent || isContentLimit || failures >= maxFailuresBeforeQuarantine;
    const effectiveCooldown = Number.isFinite(cooldownMs)
      ? cooldownMs
      : (isContentLimit ? contentLimitCooldownMs : quarantineCooldownMs);
    const entry = {
      key: fileKey,
      reason,
      message: isContentLimit ? SYNC_ERROR_MESSAGES.CONTENT_LIMIT : (err?.message || reason),
      failures,
      permanent: Boolean(permanent || prev?.permanent),
      retryAfter: isTripped ? now() + effectiveCooldown : 0,
    };
    quarantine.set(fileKey, entry);
    return entry;
  }

  function isQuarantined(fileKey) {
    if (!fileKey) return false;
    const entry = quarantine.get(fileKey);
    if (!entry || !entry.retryAfter) return false;
    if (now() >= entry.retryAfter) {
      if (!entry.permanent) quarantine.delete(fileKey);
      return false;
    }
    return true;
  }

  function clearFailure(fileKey) {
    if (fileKey) quarantine.delete(fileKey);
  }

  function clearAllQuarantines({ includePermanent = false } = {}) {
    for (const [k, entry] of quarantine.entries()) {
      if (includePermanent || !entry.permanent) quarantine.delete(k);
    }
  }

  function getQuarantined() {
    const active = [];
    const currentNow = now();
    for (const [k, entry] of quarantine.entries()) {
      if (entry.retryAfter && currentNow < entry.retryAfter) {
        active.push({ key: k, reason: entry.reason, message: entry.message || null, failures: entry.failures, retryAfter: entry.retryAfter });
      }
    }
    return active;
  }

  return {
    call,
    manifest,
    recordFailure,
    isQuarantined,
    clearFailure,
    clearAllQuarantines,
    getQuarantined,
    isTreeTruncated,
  };
}

module.exports = {
  SYNC_ERROR_MESSAGES,
  safeRandomUuid,
  syncError,
  createCancelToken,
  createTransport,
  isTreeTruncated,
  TRUNCATION_REASONS,
};
