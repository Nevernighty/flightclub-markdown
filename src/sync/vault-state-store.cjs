"use strict";

const { foldPath, canonicalizeRelPath } = require("./paths.cjs");
const { safeRandomUuid } = require("./transport.cjs");

const DB_NAME = "fc-sync-db-v2";
const DB_VERSION = 1;
const STORE_ENTRIES = "entries";
const STORE_META = "meta";
const SCHEMA_VERSION = 2;
const CHUNK_SIZE = 25;

function createVaultStateStore({
  app,
  rootId,
  pluginId = "flightclub-markdown",
  idbFactory = (typeof indexedDB !== "undefined" ? indexedDB : null),
  now = () => Date.now(),
} = {}) {
  const safeRootId = String(rootId || "default");
  const appId = String(app?.appId || "default-app");
  const vaultKey = `${appId}:${safeRootId}`;
  const anchorStorageKey = `fc-sync-anchor:${safeRootId}`;
  const memoryEntries = new Map();
  let memoryAnchor = null;
  let dbPromise = null;
  let currentInstanceId = null;

  function markerPath() {
    const cfg = String(app?.vault?.configDir || ".obsidian").replace(/\/+$/, "");
    return `${cfg}/plugins/${pluginId}/.fc-instance.json`;
  }

  function loadAnchorForKey(storageKey, fallbackMem = null) {
    try {
      if (typeof app?.loadLocalStorage === "function") {
        const raw = app.loadLocalStorage(storageKey);
        if (raw && typeof raw === "object" && typeof raw.instanceId === "string") {
          return raw;
        }
        if (typeof raw === "string" && raw.trim().startsWith("{")) {
          const parsed = JSON.parse(raw);
          if (parsed && typeof parsed.instanceId === "string") {
            return parsed;
          }
        }
        return null;
      }
    } catch {}
    return fallbackMem;
  }

  function loadAnchor() {
    const found = loadAnchorForKey(anchorStorageKey, memoryAnchor);
    if (found) memoryAnchor = found;
    return found;
  }

  function saveAnchor(anchor) {
    memoryAnchor = anchor || null;
    try {
      if (typeof app?.saveLocalStorage === "function") {
        app.saveLocalStorage(anchorStorageKey, anchor || null);
      }
    } catch {}
  }

  async function readInstanceMarker() {
    const adapter = app?.vault?.adapter;
    if (!adapter || typeof adapter.exists !== "function" || typeof adapter.read !== "function") return null;
    try {
      const p = markerPath();
      if (!(await adapter.exists(p))) return null;
      const raw = await adapter.read(p);
      const parsed = JSON.parse(String(raw || ""));
      if (parsed && typeof parsed.instanceId === "string") return parsed;
    } catch {}
    return null;
  }

  async function writeInstanceMarker(marker) {
    const adapter = app?.vault?.adapter;
    if (!adapter || typeof adapter.write !== "function") return;
    try {
      const p = markerPath();
      const dir = p.slice(0, p.lastIndexOf("/"));
      if (dir && typeof adapter.exists === "function" && typeof adapter.mkdir === "function") {
        if (!(await adapter.exists(dir))) await adapter.mkdir(dir);
      }
      await adapter.write(p, JSON.stringify(marker, null, 2) + "\n");
    } catch {}
  }

  function openDb() {
    if (!idbFactory || typeof idbFactory.open !== "function") return Promise.resolve(null);
    if (dbPromise) return dbPromise;
    dbPromise = new Promise((resolve) => {
      try {
        const req = idbFactory.open(DB_NAME, DB_VERSION);
        req.onupgradeneeded = () => {
          const db = req.result;
          if (!db.objectStoreNames.contains(STORE_ENTRIES)) {
            db.createObjectStore(STORE_ENTRIES, { keyPath: "pk" });
          }
          if (!db.objectStoreNames.contains(STORE_META)) {
            db.createObjectStore(STORE_META, { keyPath: "vaultKey" });
          }
        };
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => {
          dbPromise = null;
          resolve(null);
        };
      } catch {
        dbPromise = null;
        resolve(null);
      }
    });
    return dbPromise;
  }

  async function loadIdbEntries(targetVaultKey = vaultKey) {
    const db = await openDb();
    if (!db) return targetVaultKey === vaultKey ? new Map(memoryEntries) : new Map();
    return new Promise((resolve) => {
      try {
        const tx = db.transaction([STORE_ENTRIES], "readonly");
        const store = tx.objectStore(STORE_ENTRIES);
        const out = new Map();
        const prefix = targetVaultKey + "::";
        const req = typeof store.getAll === "function" ? store.getAll() : null;
        if (req) {
          req.onsuccess = () => {
            for (const row of req.result || []) {
              if (typeof row?.pk === "string" && row.pk.startsWith(prefix) && row.entry?.fileId) {
                out.set(row.entry.fileId, row.entry);
              }
            }
            resolve(out);
          };
          req.onerror = () => resolve(targetVaultKey === vaultKey ? new Map(memoryEntries) : new Map());
        } else {
          resolve(targetVaultKey === vaultKey ? new Map(memoryEntries) : new Map());
        }
      } catch {
        resolve(targetVaultKey === vaultKey ? new Map(memoryEntries) : new Map());
      }
    });
  }

  async function clearIdbEntries() {
    memoryEntries.clear();
    const db = await openDb();
    if (!db) return;
    const prefix = vaultKey + "::";
    await new Promise((resolve) => {
      try {
        const tx = db.transaction([STORE_ENTRIES], "readwrite");
        const store = tx.objectStore(STORE_ENTRIES);
        const getReq = store.getAllKeys ? store.getAllKeys() : null;
        if (getReq) {
          getReq.onsuccess = () => {
            for (const key of getReq.result || []) {
              if (typeof key === "string" && key.startsWith(prefix)) store.delete(key);
            }
          };
        }
        tx.oncomplete = () => resolve();
        tx.onerror = () => resolve();
        tx.onabort = () => resolve();
      } catch {
        resolve();
      }
    });
  }

  async function writeIdbChunk(upserts, deleteIds) {
    const db = await openDb();
    if (!db) return;
    const prefix = vaultKey + "::";
    await new Promise((resolve) => {
      try {
        const tx = db.transaction([STORE_ENTRIES], "readwrite");
        const store = tx.objectStore(STORE_ENTRIES);
        for (const entry of upserts) {
          if (entry && entry.fileId) {
            store.put({ pk: prefix + entry.fileId, vaultKey, entry });
          }
        }
        for (const id of deleteIds) {
          if (id) store.delete(prefix + id);
        }
        tx.oncomplete = () => resolve();
        tx.onerror = () => resolve();
        tx.onabort = () => resolve();
      } catch {
        resolve();
      }
    });
  }

  function normalizeLegacyEntries(legacyDriveFiles) {
    const out = [];
    if (!legacyDriveFiles) return out;
    const iter = legacyDriveFiles instanceof Map
      ? [...legacyDriveFiles.entries()]
      : Array.isArray(legacyDriveFiles)
        ? legacyDriveFiles
        : Object.entries(legacyDriveFiles);
    for (const [rawPath, row] of iter) {
      if (!row || typeof row !== "object" || !row.fileId || row.kind === "platform") continue;
      const relPath = canonicalizeRelPath(row.sourcePath || rawPath);
      if (!relPath) continue;
      out.push({
        fileId: String(row.fileId),
        relPath,
        localPath: canonicalizeRelPath(rawPath),
        version: row.version != null ? String(row.version) : "",
        sha256: row.sha256 || "",
        remoteSha256: row.remoteSha256 || row.sha256 || "",
        localMtime: Number.isFinite(row.localMtime) ? row.localMtime : null,
        localSize: Number.isFinite(row.localSize) ? row.localSize : null,
        kind: row.kind || "markdown",
        userId: row.userId || null,
        bindingRevision: row.bindingRevision || null,
        canEdit: Boolean(row.canEdit),
        propsVersion: row.propsVersion || 0,
      });
    }
    return out;
  }

  async function init({ legacyDriveFiles = null, localDiskFileCount = 0 } = {}) {
    const diskCount = Math.max(0, Math.floor(Number(localDiskFileCount) || 0));
    let anchor = loadAnchor();
    const marker = await readInstanceMarker();
    let idbEntries = await loadIdbEntries(vaultKey);
    memoryEntries.clear();
    for (const [id, entry] of idbEntries.entries()) memoryEntries.set(id, entry);

    const legacyList = normalizeLegacyEntries(legacyDriveFiles);

    // Root-ID discovery/migration guard: first run may bootstrap with rootId="default" before vaultRootId is
    // learned; when restarted with the real vaultRootId on the SAME appId + instanceId, migrate anchor & IDB
    // cleanly instead of falsely flagging COPIED_VAULT!
    if (!anchor && marker && marker.appId === appId && marker.rootId && marker.rootId !== safeRootId) {
      const prevAnchor = loadAnchorForKey(`fc-sync-anchor:${marker.rootId}`);
      if (prevAnchor && prevAnchor.instanceId === marker.instanceId && prevAnchor.appId === appId) {
        const migratedEntries = await loadIdbEntries(`${appId}:${marker.rootId}`);
        if (migratedEntries.size > 0) {
          idbEntries = migratedEntries;
          memoryEntries.clear();
          for (const [id, entry] of migratedEntries.entries()) memoryEntries.set(id, entry);
          const list = [...migratedEntries.values()];
          for (let i = 0; i < list.length; i += CHUNK_SIZE) {
            await writeIdbChunk(list.slice(i, i + CHUNK_SIZE), []);
          }
        }
        anchor = {
          ...prevAnchor,
          rootId: safeRootId,
          lastCommitAt: now(),
          schemaVersion: SCHEMA_VERSION,
        };
        currentInstanceId = anchor.instanceId;
        saveAnchor(anchor);
        await writeInstanceMarker({ ...marker, rootId: safeRootId, schemaVersion: SCHEMA_VERSION });
      }
    }

    // Case 1: COPIED VAULT — marker belongs to another vault/appId OR legacy data.json transplanted onto empty disk.
    const markerMismatch = Boolean(
      marker && (
        !anchor ||
        anchor.instanceId !== marker.instanceId ||
        (marker.appId && marker.appId !== appId)
      ),
    );
    const transplantedEmptyLegacy = Boolean(!anchor && idbEntries.size === 0 && legacyList.length > 0 && diskCount === 0);
    if (markerMismatch || transplantedEmptyLegacy) {
      await clearIdbEntries();
      const freshId = safeRandomUuid();
      currentInstanceId = freshId;
      const nextAnchor = {
        instanceId: freshId,
        appId,
        rootId: safeRootId,
        lastFileCount: diskCount,
        lastCommitAt: now(),
        schemaVersion: SCHEMA_VERSION,
      };
      saveAnchor(nextAnchor);
      await writeInstanceMarker({ instanceId: freshId, appId, rootId: safeRootId, createdAt: now(), schemaVersion: SCHEMA_VERSION });
      return {
        vaultState: "COPIED_VAULT",
        instanceId: freshId,
        baseCount: 0,
        localDiskFileCount: diskCount,
        migratedFromDataJson: false,
        warning: "Виявлено копію Vault — локальну базу синхронізації скинуто для безпечного завантаження з Drive.",
      };
    }

    // Case 2: EMPTIED VAULT — same vault instance previously held >= 10 synced files, now disk has 0 files!
    const knownBaseCount = Math.max(idbEntries.size, Number(anchor?.lastFileCount) || 0);
    if (anchor && anchor.appId === appId && knownBaseCount >= 10 && diskCount === 0) {
      currentInstanceId = anchor.instanceId;
      return {
        vaultState: "EMPTIED_VAULT",
        instanceId: anchor.instanceId,
        baseCount: knownBaseCount,
        localDiskFileCount: 0,
        migratedFromDataJson: false,
        warning: `Локальний Vault порожній (0 файлів), хоча раніше було синхронізовано ${knownBaseCount} ф. Синхронізацію зупинено для захисту Drive.`,
      };
    }

    // Case 3: IDB EVICTED (e.g. iOS/WebView storage cleanup) — anchor remembers synced vault, disk intact, IDB empty.
    if (anchor && anchor.appId === appId && (Number(anchor.lastFileCount) || 0) >= 1 && diskCount > 0 && idbEntries.size === 0) {
      currentInstanceId = anchor.instanceId;
      return {
        vaultState: "IDB_EVICTED",
        instanceId: anchor.instanceId,
        baseCount: 0,
        localDiskFileCount: diskCount,
        migratedFromDataJson: false,
        warning: null,
      };
    }

    // Case 4: One-time safe migration from legacy data.json into IndexedDB when disk files are present.
    if (!anchor && idbEntries.size === 0 && legacyList.length > 0 && diskCount > 0) {
      const freshId = safeRandomUuid();
      currentInstanceId = freshId;
      await commitBatch({ upserts: legacyList, localFileCount: diskCount });
      await writeInstanceMarker({ instanceId: freshId, appId, rootId: safeRootId, createdAt: now(), schemaVersion: SCHEMA_VERSION });
      return {
        vaultState: "NORMAL",
        instanceId: freshId,
        baseCount: memoryEntries.size,
        localDiskFileCount: diskCount,
        migratedFromDataJson: true,
        warning: null,
      };
    }

    // Case 5: FRESH vault (first time connecting).
    if (!anchor && idbEntries.size === 0) {
      const freshId = safeRandomUuid();
      currentInstanceId = freshId;
      saveAnchor({
        instanceId: freshId,
        appId,
        rootId: safeRootId,
        lastFileCount: diskCount,
        lastCommitAt: now(),
        schemaVersion: SCHEMA_VERSION,
      });
      await writeInstanceMarker({ instanceId: freshId, appId, rootId: safeRootId, createdAt: now(), schemaVersion: SCHEMA_VERSION });
      return {
        vaultState: "FRESH",
        instanceId: freshId,
        baseCount: 0,
        localDiskFileCount: diskCount,
        migratedFromDataJson: false,
        warning: null,
      };
    }

    // Case 5b: Explicitly reset/restored baseline (confirmRestoreFromDrive / resetLocalBaseline -> lastFileCount: 0, empty IDB).
    if (anchor && anchor.appId === appId && idbEntries.size === 0 && (Number(anchor.lastFileCount) || 0) === 0) {
      currentInstanceId = anchor.instanceId;
      return {
        vaultState: "FRESH",
        instanceId: anchor.instanceId,
        baseCount: 0,
        localDiskFileCount: diskCount,
        migratedFromDataJson: false,
        warning: null,
      };
    }

    // Case 6: NORMAL synced vault.
    currentInstanceId = anchor?.instanceId || safeRandomUuid();
    if (!marker) {
      await writeInstanceMarker({ instanceId: currentInstanceId, appId, rootId: safeRootId, createdAt: now(), schemaVersion: SCHEMA_VERSION });
    }
    return {
      vaultState: "NORMAL",
      instanceId: currentInstanceId,
      baseCount: memoryEntries.size,
      localDiskFileCount: diskCount,
      migratedFromDataJson: false,
      warning: null,
    };
  }

  async function commitBatch({ upserts = [], deleteIds = [], localFileCount, lastManifestSig } = {}) {
    const cleanUpserts = Array.isArray(upserts) ? upserts.filter((e) => e && e.fileId) : [];
    const cleanDeletes = Array.isArray(deleteIds) ? deleteIds.filter(Boolean) : [];
    for (const entry of cleanUpserts) memoryEntries.set(entry.fileId, { ...entry });
    for (const id of cleanDeletes) memoryEntries.delete(id);

    for (let i = 0; i < cleanUpserts.length; i += CHUNK_SIZE) {
      await writeIdbChunk(cleanUpserts.slice(i, i + CHUNK_SIZE), []);
    }
    for (let i = 0; i < cleanDeletes.length; i += CHUNK_SIZE) {
      await writeIdbChunk([], cleanDeletes.slice(i, i + CHUNK_SIZE));
    }

    const prev = loadAnchor();
    const instanceId = currentInstanceId || prev?.instanceId || safeRandomUuid();
    currentInstanceId = instanceId;
    saveAnchor({
      instanceId,
      appId,
      rootId: safeRootId,
      lastFileCount: Number.isFinite(localFileCount) ? localFileCount : memoryEntries.size,
      lastCommitAt: now(),
      schemaVersion: SCHEMA_VERSION,
      ...(lastManifestSig !== undefined ? { lastManifestSig } : (prev?.lastManifestSig ? { lastManifestSig: prev.lastManifestSig } : {})),
    });
  }

  async function getAllEntries() {
    return new Map(memoryEntries);
  }

  function getEntryById(fileId) {
    return fileId ? (memoryEntries.get(String(fileId)) || null) : null;
  }

  function getEntryByPath(relPath) {
    const key = foldPath(canonicalizeRelPath(String(relPath || "")));
    if (!key) return null;
    for (const entry of memoryEntries.values()) {
      if (foldPath(entry.relPath || entry.localPath || "") === key) return entry;
    }
    return null;
  }

  async function resetLocalBaseline() {
    await clearIdbEntries();
    const instanceId = currentInstanceId || loadAnchor()?.instanceId || safeRandomUuid();
    currentInstanceId = instanceId;
    saveAnchor({
      instanceId,
      appId,
      rootId: safeRootId,
      lastFileCount: 0,
      lastCommitAt: now(),
      schemaVersion: SCHEMA_VERSION,
    });
    await writeInstanceMarker({ instanceId, appId, rootId: safeRootId, createdAt: now(), schemaVersion: SCHEMA_VERSION });
  }

  async function confirmRestoreFromDrive() {
    await resetLocalBaseline();
  }

  function getAnchor() {
    return loadAnchor();
  }

  return {
    init,
    getAllEntries,
    getEntryById,
    getEntryByPath,
    commitBatch,
    confirmRestoreFromDrive,
    resetLocalBaseline,
    getAnchor,
  };
}

module.exports = {
  createVaultStateStore,
  DB_NAME,
  SCHEMA_VERSION,
};
