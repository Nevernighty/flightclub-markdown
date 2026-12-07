"use strict";

const ORIGIN = "https://flightclub.com.ua";
const PLUGIN = "flightclub-markdown";
const SEMVER = /^(0|[1-9]\d{0,4})\.(0|[1-9]\d{0,4})\.(0|[1-9]\d{0,4})$/;
const MAX_ARCHIVE = 2 * 1024 * 1024;
const failure = (code, detail) => Object.assign(new Error(detail ? code + ": " + detail : code), { code });
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
function safeParseJsonResponse(response) {
  if (!response) return null;
  try {
    if (response.json && typeof response.json === "object") return response.json;
  } catch {
    // Obsidian's response.json getter throws SyntaxError on non-JSON bodies
  }
  if (typeof response.text === "string" && response.text.trim().startsWith("{")) {
    try {
      return JSON.parse(response.text);
    } catch {
      return null;
    }
  }
  return null;
}
const compare = (a, b) => {
  if (!SEMVER.test(a || "") || !SEMVER.test(b || "")) throw failure("INVALID_VERSION");
  const x = a.split(".").map(Number), y = b.split(".").map(Number);
  for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] > y[i] ? 1 : -1;
  return 0;
};
async function sha(bytes) {
  return Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", bytes)), x => x.toString(16).padStart(2, "0")).join("");
}
function parseRelease(value) {
  const r = value?.release;
  if (value?.ok !== true || !r || !SEMVER.test(r.version || "") || !SEMVER.test(r.minimumVersion || "") ||
      !SEMVER.test(r.minAppVersion || "") || compare(r.minimumVersion, r.version) > 0 ||
      !/^[a-f0-9]{64}$/.test(r.sha256 || "") || !Number.isSafeInteger(r.bytes) || r.bytes < 1 || r.bytes > MAX_ARCHIVE ||
      r.url !== ORIGIN + "/downloads/" + PLUGIN + "-v" + r.version + ".zip") throw failure("INVALID_RELEASE");
  const history = Array.isArray(r.history) ? r.history.slice(0, 8).flatMap(entry => {
    if (!SEMVER.test(entry?.version || "") || compare(entry.version, r.version) > 0 || !Array.isArray(entry.changes)) return [];
    const changes = entry.changes.slice(0, 8).filter(change => typeof change === "string" && change.trim() && change.length <= 400);
    return changes.length ? [{ version: entry.version, changes }] : [];
  }) : [];
  return Object.freeze({ version: r.version, minimumVersion: r.minimumVersion, minAppVersion: r.minAppVersion, sha256: r.sha256, bytes: r.bytes, url: r.url, history });
}

function createPluginUpdater({ requestUrl, getVersion, onState = () => {}, now = Date.now }) {
  let state = { status: "unchecked", installedVersion: getVersion(), release: null, verifiedAt: 0, error: null };
  let checking = null;
  const publish = patch => {
    state = { ...state, ...patch, installedVersion: getVersion() };
    onState({ ...state });
    return { ...state };
  };
  async function check(force = false) {
    if (checking) return checking;
    if (!force && state.verifiedAt && now() - state.verifiedAt < (state.error ? 30000 : 600000)) return { ...state };
    checking = (async () => {
      let lastError = null;
      for (let attempt = 1; attempt <= 3; attempt++) {
        try {
          const bust = (force || attempt > 1) ? "&_ts=" + now() : "";
          const response = await requestUrl({
            url: ORIGIN + "/m/obsidian-sync?obsidian=release-v1" + bust,
            method: "GET",
            headers: { "Cache-Control": "no-cache", "Pragma": "no-cache" },
            throw: false,
          });
          if (!response || response.status !== 200) throw failure("UPDATE_CHECK_UNAVAILABLE", "HTTP " + (response?.status || 0));
          const parsedBody = safeParseJsonResponse(response);
          const release = parseRelease(parsedBody), installed = getVersion();
          const status = compare(installed, release.minimumVersion) < 0 ? "required" : compare(installed, release.version) < 0 ? "available" : "current";
          return publish({ status, release, verifiedAt: now(), error: null });
        } catch (error) {
          lastError = error;
          if (error?.code === "INVALID_RELEASE" || error?.code === "INVALID_VERSION") break;
          if (attempt < 3) await sleep(attempt * 150);
        }
      }
      return publish({ status: state.status === "required" ? "required" : "unavailable", verifiedAt: now(), error: lastError?.code || "UPDATE_CHECK_UNAVAILABLE" });
    })();
    try { return await checking; } finally { checking = null; }
  }
  async function install() {
    throw failure("COMMUNITY_MANAGED_UPDATE");
  }
  return Object.freeze({
    COMMUNITY_MANAGED: true,
    check,
    install,
    snapshot: () => ({ ...state }),
    blocked: () => !["current", "available"].includes(state.status),
  });
}

module.exports = {
  COMMUNITY_MANAGED: true,
  createPluginUpdater,
  parseRelease,
  compareVersions: compare,
  sha256: sha,
};
