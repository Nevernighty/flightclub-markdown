"use strict";

const { readCanvas, checkCanvasMonotonicity } = require("../canvas-sync.cjs");
const { canonicalizeRelPath, foldPath } = require("./paths.cjs");

const DEFAULT_MAX_AGE_MS = 14 * 24 * 60 * 60 * 1000; // 14 days
const DEFAULT_MAX_TOTAL_BYTES = 256 * 1024 * 1024; // 256 MB
const DEFAULT_MIN_CANVAS_SNAPSHOTS = 20;

const SHA256_K_WAL = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

function toUint8(data) {
  if (data instanceof Uint8Array) return data;
  if (data instanceof ArrayBuffer) return new Uint8Array(data);
  if (ArrayBuffer.isView(data)) return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
  if (typeof data === "string") return new TextEncoder().encode(data);
  return new Uint8Array(0);
}

function toArrayBuffer(u8) {
  return u8.buffer.slice(u8.byteOffset, u8.byteOffset + u8.byteLength);
}

function sha256Js(bytes) {
  const data = toUint8(bytes);
  const bitLen = data.length * 8;
  const padLen = ((data.length + 9 + 63) >> 6) << 6;
  const buf = new Uint8Array(padLen);
  buf.set(data);
  buf[data.length] = 0x80;
  const dv = new DataView(buf.buffer);
  dv.setUint32(padLen - 8, Math.floor(bitLen / 0x100000000), false);
  dv.setUint32(padLen - 4, bitLen >>> 0, false);
  let h0 = 0x6a09e667, h1 = 0xbb67ae85, h2 = 0x3c6ef372, h3 = 0xa54ff53a;
  let h4 = 0x510e527f, h5 = 0x9b05688c, h6 = 0x1f83d9ab, h7 = 0x5be0cd19;
  const w = new Uint32Array(64);
  for (let off = 0; off < padLen; off += 64) {
    for (let i = 0; i < 16; i++) w[i] = dv.getUint32(off + i * 4, false);
    for (let i = 16; i < 64; i++) {
      const a = w[i - 15], b = w[i - 2];
      const s0 = ((a >>> 7) | (a << 25)) ^ ((a >>> 18) | (a << 14)) ^ (a >>> 3);
      const s1 = ((b >>> 17) | (b << 15)) ^ ((b >>> 19) | (b << 13)) ^ (b >>> 10);
      w[i] = (w[i - 16] + s0 + w[i - 7] + s1) >>> 0;
    }
    let a = h0, b = h1, c = h2, d = h3, e = h4, f = h5, g = h6, h = h7;
    for (let i = 0; i < 64; i++) {
      const S1 = ((e >>> 6) | (e << 26)) ^ ((e >>> 11) | (e << 21)) ^ ((e >>> 25) | (e << 7));
      const ch = (e & f) ^ (~e & g);
      const t1 = (h + S1 + ch + SHA256_K_WAL[i] + w[i]) >>> 0;
      const S0 = ((a >>> 2) | (a << 30)) ^ ((a >>> 13) | (a << 19)) ^ ((a >>> 22) | (a << 10));
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const t2 = (S0 + maj) >>> 0;
      h = g; g = f; f = e; e = (d + t1) >>> 0; d = c; c = b; b = a; a = (t1 + t2) >>> 0;
    }
    h0 = (h0 + a) >>> 0; h1 = (h1 + b) >>> 0; h2 = (h2 + c) >>> 0; h3 = (h3 + d) >>> 0;
    h4 = (h4 + e) >>> 0; h5 = (h5 + f) >>> 0; h6 = (h6 + g) >>> 0; h7 = (h7 + h) >>> 0;
  }
  return [h0, h1, h2, h3, h4, h5, h6, h7].map((v) => v.toString(16).padStart(8, "0")).join("");
}

async function computeSha256(bytes) {
  const u8 = toUint8(bytes);
  try {
    if (typeof crypto !== "undefined" && crypto?.subtle?.digest) {
      const digest = await crypto.subtle.digest("SHA-256", u8);
      return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
    }
  } catch {}
  return sha256Js(u8);
}

function makeWalError(code, message) {
  return Object.assign(new Error(message || code), { code, name: "SafeVaultIoError" });
}

function sanitizeWalRelPath(relPath) {
  const clean = canonicalizeRelPath(String(relPath || "file"));
  const flat = clean
    .replace(/\//g, "__")
    .replace(/[<>:"\\|?*\x00-\x1f\x7f]/gu, "-")
    .replace(/[. ]+$/u, "")
    .trim();
  if (!flat) return "file";
  if (flat.length <= 100) return flat;
  const dot = flat.lastIndexOf(".");
  const ext = dot > 0 && flat.length - dot <= 16 ? flat.slice(dot) : "";
  const stem = ext ? flat.slice(0, -ext.length) : flat;
  return `${stem.slice(0, 44)}__${stem.slice(-Math.max(12, 50 - ext.length))}${ext}`;
}

function formatUtcDateDay(ts) {
  const d = new Date(ts);
  const pad = (n) => String(n).padStart(2, "0");
  return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`;
}

function formatConflictStamp(ts) {
  const d = new Date(ts);
  const pad = (n) => String(n).padStart(2, "0");
  return `${d.getUTCFullYear()}${pad(d.getUTCMonth() + 1)}${pad(d.getUTCDate())}-${pad(d.getUTCHours())}${pad(d.getUTCMinutes())}${pad(d.getUTCSeconds())}`;
}

function isCanvasPath(filePath) {
  return /\.canvas$/i.test(String(filePath || ""));
}

function countCanvasNodes(bytesOrText) {
  try {
    const text = typeof bytesOrText === "string"
      ? bytesOrText
      : new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(toUint8(bytesOrText));
    const doc = readCanvas(text);
    return doc ? doc.nodes.length : null;
  } catch {
    return null;
  }
}

function buildVisibleConflictSiblingPath(localPath, { tag = "conflict-remote", stamp = null, exists = () => false, now = () => Date.now() } = {}) {
  const clean = canonicalizeRelPath(String(localPath || "note.md"));
  const slash = clean.lastIndexOf("/");
  const dir = slash >= 0 ? clean.slice(0, slash) : "";
  const base = slash >= 0 ? clean.slice(slash + 1) : clean;
  const dot = base.lastIndexOf(".");
  const hasExt = dot > 0 && base.length - dot <= 16;
  const stem = hasExt ? base.slice(0, dot) : base;
  const ext = hasExt ? base.slice(dot) : "";
  const ts = stamp || formatConflictStamp(now());
  for (let suffix = 0; suffix < 100; suffix++) {
    const name = suffix === 0 ? `${stem}.${tag}-${ts}${ext}` : `${stem}.${tag}-${ts}-${suffix}${ext}`;
    const candidate = dir ? `${dir}/${name}` : name;
    if (!exists(candidate)) return candidate;
  }
  return dir ? `${dir}/${stem}.${tag}-${ts}-${now()}${ext}` : `${stem}.${tag}-${ts}-${now()}${ext}`;
}

/**
 * Single mutation choke point for all synced Vault file writes, deletes & renames (INV-1 + INV-3).
 * Fail-closed: if a pre-image WAL snapshot cannot be written & verified, the overwrite/delete is ABORTED.
 */
function createSafeVaultIo({
  app,
  TFile,
  TFolder,
  pluginId = "flightclub-markdown",
  walDir = null,
  maxAgeMs = DEFAULT_MAX_AGE_MS,
  maxTotalBytes = DEFAULT_MAX_TOTAL_BYTES,
  minCanvasSnapshotsPerFile = DEFAULT_MIN_CANVAS_SNAPSHOTS,
  requireAdapter = false,
  now = () => Date.now(),
  markInternalPath = () => {},
} = {}) {
  const vault = app?.vault;
  const memoryIndex = [];
  const memoryBlobs = new Map();
  let seqCounter = 0;

  function resolveWalRoot() {
    if (walDir) return String(walDir).replace(/\/+$/, "");
    const cfg = String(vault?.configDir || ".obsidian").replace(/\/+$/, "");
    return `${cfg}/plugins/${pluginId}/wal`;
  }

  function indexFilePath() {
    return `${resolveWalRoot()}/wal-index.jsonl`;
  }

  function getWritableAdapter() {
    const adapter = vault?.adapter;
    if (!adapter || typeof adapter !== "object") return null;
    if (typeof adapter.writeBinary === "function" || typeof adapter.write === "function") return adapter;
    return null;
  }

  async function ensureAdapterDir(adapter, dirPath) {
    if (!dirPath || typeof adapter.mkdir !== "function") return;
    const parts = dirPath.split("/").filter(Boolean);
    let cur = "";
    for (const part of parts) {
      cur = cur ? `${cur}/${part}` : part;
      const exists = typeof adapter.exists === "function" ? await adapter.exists(cur) : false;
      if (!exists) {
        try { await adapter.mkdir(cur); } catch {}
      }
    }
  }

  async function ensureVaultFolder(folderPath) {
    if (!folderPath || !vault) return;
    const parts = folderPath.split("/").filter(Boolean);
    let cur = "";
    for (const part of parts) {
      cur = cur ? `${cur}/${part}` : part;
      const existing = vault.getAbstractFileByPath?.(cur);
      if (TFolder && existing instanceof TFolder) continue;
      if (existing && Array.isArray(existing.children)) continue;
      markInternalPath(cur);
      try { await vault.createFolder?.(cur); } catch {}
    }
  }

  async function readExistingBytes(fileObj) {
    if (!fileObj || !vault) return null;
    if (typeof vault.readBinary === "function") {
      return toUint8(await vault.readBinary(fileObj));
    }
    if (typeof vault.read === "function") {
      return toUint8(await vault.read(fileObj));
    }
    if (typeof vault.cachedRead === "function") {
      return toUint8(await vault.cachedRead(fileObj));
    }
    if (fileObj.content !== undefined && fileObj.content !== null) {
      return toUint8(fileObj.content);
    }
    return null;
  }

  function resolveFileObj(fileOrPath) {
    if (!fileOrPath) return { fileObj: null, path: "" };
    if (typeof fileOrPath === "string") {
      const p = canonicalizeRelPath(fileOrPath);
      const found = vault?.getAbstractFileByPath?.(p) || vault?.getAbstractFileByPath?.(fileOrPath) || null;
      const isFile = found && (typeof TFile === "function" ? found instanceof TFile : !Array.isArray(found.children));
      return { fileObj: isFile ? found : null, path: isFile ? found.path : fileOrPath };
    }
    const isFile = typeof TFile === "function" ? fileOrPath instanceof TFile : !Array.isArray(fileOrPath.children);
    return { fileObj: isFile ? fileOrPath : null, path: String(fileOrPath.path || "") };
  }

  async function readIndexEntries() {
    const adapter = getWritableAdapter();
    if (!adapter || typeof adapter.read !== "function") {
      return [...memoryIndex];
    }
    try {
      const idxPath = indexFilePath();
      const exists = typeof adapter.exists === "function" ? await adapter.exists(idxPath) : true;
      if (!exists) return [...memoryIndex];
      const raw = String(await adapter.read(idxPath) || "");
      const parsed = [];
      for (const line of raw.split(/\r?\n/)) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        try {
          const obj = JSON.parse(trimmed);
          if (obj && typeof obj === "object" && typeof obj.walFile === "string") parsed.push(obj);
        } catch {}
      }
      return parsed;
    } catch {
      return [...memoryIndex];
    }
  }

  async function writeIndexEntries(entries) {
    const adapter = getWritableAdapter();
    memoryIndex.length = 0;
    for (const e of entries) memoryIndex.push(e);
    if (!adapter || typeof adapter.write !== "function") return;
    const idxPath = indexFilePath();
    await ensureAdapterDir(adapter, resolveWalRoot());
    const body = entries.map((e) => JSON.stringify(e)).join("\n") + (entries.length ? "\n" : "");
    await adapter.write(idxPath, body);
  }

  async function appendIndexEntry(record) {
    const adapter = getWritableAdapter();
    memoryIndex.push(record);
    if (!adapter) return;
    const idxPath = indexFilePath();
    await ensureAdapterDir(adapter, resolveWalRoot());
    const line = JSON.stringify(record) + "\n";
    if (typeof adapter.append === "function") {
      await adapter.append(idxPath, line);
    } else if (typeof adapter.write === "function") {
      let existing = "";
      try {
        if (typeof adapter.exists !== "function" || await adapter.exists(idxPath)) {
          existing = String(await adapter.read(idxPath) || "");
        }
      } catch {}
      await adapter.write(idxPath, existing + line);
    }
  }

  async function pruneWalRetention() {
    const entries = await readIndexEntries();
    if (!entries.length) return { pruned: 0, kept: entries.length };
    const tsNow = now();
    let totalBytes = 0;
    for (const e of entries) totalBytes += Math.max(0, Number(e.prevBytes) || 0);
    if (totalBytes <= maxTotalBytes) {
      return { pruned: 0, kept: entries.length };
    }

    // Count newest snapshots per .canvas path so we NEVER drop below minCanvasSnapshotsPerFile.
    const canvasNewestByPath = new Map();
    const sortedNewestFirst = [...entries].sort((a, b) => (Number(b.ts) || 0) - (Number(a.ts) || 0));
    const protectedWalFiles = new Set();
    for (const e of sortedNewestFirst) {
      if (isCanvasPath(e.path)) {
        const key = foldPath(e.path);
        const count = canvasNewestByPath.get(key) || 0;
        if (count < minCanvasSnapshotsPerFile) {
          canvasNewestByPath.set(key, count + 1);
          protectedWalFiles.add(e.walFile);
        }
      }
    }

    // Prune oldest entries that are BOTH older than maxAgeMs AND exceeding maxTotalBytes (never protected Canvas snapshots).
    const sortedOldestFirst = [...entries].sort((a, b) => (Number(a.ts) || 0) - (Number(b.ts) || 0));
    const toRemove = new Set();
    let remainingBytes = totalBytes;
    const adapter = getWritableAdapter();
    for (const e of sortedOldestFirst) {
      if (remainingBytes <= maxTotalBytes) break;
      const age = tsNow - (Number(e.ts) || 0);
      if (age <= maxAgeMs) continue;
      if (protectedWalFiles.has(e.walFile)) continue;
      toRemove.add(e.walFile);
      remainingBytes -= Math.max(0, Number(e.prevBytes) || 0);
      memoryBlobs.delete(e.walFile);
      if (adapter && typeof adapter.remove === "function") {
        try { await adapter.remove(e.walFile); } catch {}
      }
    }
    if (toRemove.size > 0) {
      const kept = entries.filter((e) => !toRemove.has(e.walFile));
      await writeIndexEntries(kept).catch(() => {});
      return { pruned: toRemove.size, kept: kept.length };
    }
    return { pruned: 0, kept: entries.length };
  }

  /**
   * Capture & verify a pre-image WAL snapshot BEFORE mutating or deleting `fileOrPath`.
   * Fail-closed: throws WAL_WRITE_FAILED if the adapter write or post-write verification fails.
   */
  async function recordPreImage(fileOrPath, meta = {}) {
    const { fileObj, path: targetPath } = resolveFileObj(fileOrPath);
    if (!fileObj || !targetPath) {
      return { skipped: true, reason: "no_existing_file", walFile: null };
    }
    const prevBytes = await readExistingBytes(fileObj);
    if (prevBytes === null) {
      throw makeWalError("WAL_WRITE_FAILED", `Не вдалося прочитати поточну версію перед записом: ${targetPath}`);
    }
    const prevSha256 = await computeSha256(prevBytes);
    const nextU8 = meta.nextBytes !== undefined
      ? toUint8(meta.nextBytes)
      : (typeof meta.nextText === "string" ? toUint8(meta.nextText) : null);
    const nextSha256 = nextU8 !== null ? await computeSha256(nextU8) : null;
    if (nextSha256 && nextSha256 === prevSha256 && meta.op !== "delete") {
      return { skipped: true, unchanged: true, prevSha256, nextSha256, walFile: null };
    }

    const ts = now();
    const seq = ++seqCounter;
    const op = String(meta.op || "write").replace(/[^a-z0-9_-]/gi, "") || "write";
    const day = formatUtcDateDay(ts);
    const safeName = sanitizeWalRelPath(targetPath);
    const walRoot = resolveWalRoot();
    const dayDir = `${walRoot}/${day}`;
    const walFile = `${dayDir}/${ts}-${seq}-${op}-${prevSha256.slice(0, 8)}-${safeName}`;

    const adapter = getWritableAdapter();
    if (!adapter && requireAdapter) {
      throw makeWalError("WAL_WRITE_FAILED", "Локальний адаптер WAL недоступний — запис заблоковано.");
    }

    if (adapter) {
      try {
        await ensureAdapterDir(adapter, dayDir);
        if (typeof adapter.writeBinary === "function") {
          await adapter.writeBinary(walFile, toArrayBuffer(prevBytes));
        } else if (typeof adapter.write === "function") {
          const text = new TextDecoder("utf-8", { fatal: false }).decode(prevBytes);
          await adapter.write(walFile, text);
        } else {
          throw new Error("WAL_ADAPTER_NO_WRITE");
        }
        // Fail-closed post-write verification: confirm WAL snapshot exists and matches exact byte length!
        if (typeof adapter.exists === "function") {
          const okExists = await adapter.exists(walFile);
          if (!okExists) throw new Error("WAL_VERIFY_MISSING");
        }
        if (typeof adapter.stat === "function") {
          const st = await adapter.stat(walFile);
          if (!st || (Number.isFinite(st.size) && st.size !== prevBytes.byteLength)) {
            throw new Error("WAL_VERIFY_SIZE_MISMATCH");
          }
        } else if (typeof adapter.readBinary === "function") {
          const rb = toUint8(await adapter.readBinary(walFile));
          if (rb.byteLength !== prevBytes.byteLength) throw new Error("WAL_VERIFY_READBACK_MISMATCH");
        }
      } catch (err) {
        throw makeWalError("WAL_WRITE_FAILED", `Помилка запису WAL-знімка (${err?.message || "io_error"}) — операцію перервано для захисту даних.`);
      }
    } else {
      memoryBlobs.set(walFile, new Uint8Array(prevBytes));
    }

    const canvas = isCanvasPath(targetPath);
    const record = {
      ts,
      op,
      reason: String(meta.reason || ""),
      path: targetPath,
      fileId: meta.fileId ? String(meta.fileId) : null,
      prevSha256,
      nextSha256,
      prevBytes: prevBytes.byteLength,
      nextBytes: nextU8 ? nextU8.byteLength : 0,
      prevNodes: canvas ? countCanvasNodes(prevBytes) : null,
      nextNodes: canvas && nextU8 ? countCanvasNodes(nextU8) : null,
      walFile,
    };

    try {
      await appendIndexEntry(record);
    } catch (err) {
      throw makeWalError("WAL_WRITE_FAILED", `Не вдалося оновити індекс WAL (${err?.message || "index_error"}) — операцію перервано.`);
    }

    // Best-effort ring retention pruning (never fails the write).
    void pruneWalRetention().catch(() => {});

    return { skipped: false, unchanged: false, prevSha256, nextSha256, prevBytes, walFile, record };
  }

  /**
   * Write a visible sibling conflict file `<Name>.<tag>-<YYYYMMDD-HHMMSS>.<ext>` next to `localPath`.
   * NEVER hidden inside Sync Archive / userIgnoreFilters.
   */
  async function writeVisibleConflictCopy(localPath, incomingContentOrBytes, opts = {}) {
    const conflictPath = buildVisibleConflictSiblingPath(localPath, {
      tag: opts.tag || "conflict-remote",
      stamp: opts.stamp || null,
      exists: (p) => Boolean(vault?.getAbstractFileByPath?.(p)),
      now,
    });
    const parentDir = conflictPath.includes("/") ? conflictPath.slice(0, conflictPath.lastIndexOf("/")) : "";
    if (parentDir) await ensureVaultFolder(parentDir);
    markInternalPath(conflictPath);
    if (typeof incomingContentOrBytes === "string" && typeof vault?.create === "function") {
      const fileObj = await vault.create(conflictPath, incomingContentOrBytes);
      return { conflictPath, fileObj };
    }
    const u8 = toUint8(incomingContentOrBytes);
    const fileObj = await vault.createBinary(conflictPath, toArrayBuffer(u8));
    return { conflictPath, fileObj };
  }

  /**
   * Safe write choke point (INV-1 + INV-3):
   * 1) Enforces `.canvas` Node/Edge Monotonicity Guard when updating an existing `.canvas` file.
   * 2) Captures & verifies fail-closed Local WAL pre-image snapshot BEFORE modifying disk.
   * 3) Performs the atomic write via Obsidian vault APIs (`vault.process` / `modifyBinary` / `create*`).
   */
  async function safeVaultWrite(fileOrPath, nextContentOrBytes, meta = {}) {
    const { fileObj, path: targetPath } = resolveFileObj(fileOrPath);
    if (!targetPath) throw makeWalError("INVALID_PATH", "Порожній шлях для запису.");
    const isText = typeof nextContentOrBytes === "string" || meta.textFile === true;
    const nextText = typeof nextContentOrBytes === "string"
      ? nextContentOrBytes
      : (isText ? new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(toUint8(nextContentOrBytes)) : null);
    const nextU8 = typeof nextContentOrBytes === "string" ? toUint8(nextContentOrBytes) : toUint8(nextContentOrBytes);

    if (fileObj) {
      // INV-3 Monotonicity Guard for existing .canvas files
      if (isCanvasPath(targetPath) && meta.enforceMonotonicity !== false && !meta.allowShrink) {
        const curBytes = await readExistingBytes(fileObj);
        const curText = curBytes ? new TextDecoder("utf-8", { fatal: false, ignoreBOM: true }).decode(curBytes) : "";
        if (curText.trim()) {
          const mono = checkCanvasMonotonicity(curText, nextText ?? "");
          if (mono.shrunk || mono.parseError) {
            let conflictPath = null;
            if (meta.onMonotonicityViolation === "conflict_copy" && nextText !== null) {
              const written = await writeVisibleConflictCopy(targetPath, nextText, { tag: meta.conflictTag || "conflict-remote" });
              conflictPath = written.conflictPath;
            }
            return {
              ok: false,
              blocked: true,
              reason: "CANVAS_MONOTONICITY_BLOCKED",
              monotonicity: mono,
              conflictPath,
              fileObj,
            };
          }
        }
      }

      // INV-1 Fail-Closed Pre-Image WAL Snapshot
      const wal = await recordPreImage(fileObj, {
        op: meta.op || "write",
        reason: meta.reason || "",
        fileId: meta.fileId || null,
        nextBytes: nextU8,
        nextText,
      });
      if (wal.unchanged && !meta.forceWrite) {
        return { ok: true, unchanged: true, walFile: null, fileObj };
      }

      markInternalPath(targetPath);
      if (typeof meta.processFn === "function" && typeof vault.process === "function") {
        let applied = false;
        await vault.process(fileObj, (disk) => {
          const res = meta.processFn(disk);
          if (res !== disk) applied = true;
          return res;
        });
        return { ok: true, applied, walFile: wal.walFile, fileObj: vault.getAbstractFileByPath?.(targetPath) || fileObj };
      }
      if (isText && nextText !== null && typeof vault.process === "function") {
        await vault.process(fileObj, () => nextText);
      } else if (typeof vault.modifyBinary === "function") {
        await vault.modifyBinary(fileObj, toArrayBuffer(nextU8));
      } else if (isText && nextText !== null && typeof vault.modify === "function") {
        await vault.modify(fileObj, nextText);
      } else {
        // Fallback replace (pre-image is already durably verified in WAL above)
        if (typeof vault.trash === "function") await vault.trash(fileObj, false);
        else if (typeof vault.delete === "function") await vault.delete(fileObj);
        const parentDir = targetPath.includes("/") ? targetPath.slice(0, targetPath.lastIndexOf("/")) : "";
        if (parentDir) await ensureVaultFolder(parentDir);
        await vault.createBinary(targetPath, toArrayBuffer(nextU8));
      }
      return { ok: true, applied: true, walFile: wal.walFile, fileObj: vault.getAbstractFileByPath?.(targetPath) || fileObj };
    }

    // Creating a new file (no existing pre-image to lose)
    const parentDir = targetPath.includes("/") ? targetPath.slice(0, targetPath.lastIndexOf("/")) : "";
    if (parentDir) await ensureVaultFolder(parentDir);
    markInternalPath(targetPath);
    let created;
    if (isText && nextText !== null && typeof vault.create === "function") {
      created = await vault.create(targetPath, nextText);
    } else {
      created = await vault.createBinary(targetPath, toArrayBuffer(nextU8));
    }
    return { ok: true, created: true, walFile: null, fileObj: vault.getAbstractFileByPath?.(targetPath) || created };
  }

  /**
   * Safe delete choke point (INV-1): captures fail-closed WAL pre-image before trashing/deleting any file.
   */
  async function safeVaultDelete(fileOrPath, meta = {}) {
    const isFolder = fileOrPath && typeof fileOrPath === "object" && (
      (typeof TFolder === "function" && fileOrPath instanceof TFolder) || Array.isArray(fileOrPath.children)
    );
    if (isFolder) {
      markInternalPath(fileOrPath.path);
      if (typeof vault.trash === "function") await vault.trash(fileOrPath, false);
      else if (typeof vault.delete === "function") await vault.delete(fileOrPath);
      return { ok: true, walFile: null };
    }
    const { fileObj, path: targetPath } = resolveFileObj(fileOrPath);
    if (!fileObj) return { ok: true, skipped: true, walFile: null };
    const wal = await recordPreImage(fileObj, {
      op: "delete",
      reason: meta.reason || "delete",
      fileId: meta.fileId || null,
    });
    // A sync archive may predate an edit, a rename or a replacement at the
    // same path. Verify the archived bytes against BOTH the WAL pre-image
    // and the current file. Never mark a rejected change as an internal edit.
    if (meta.expectedSha256 !== undefined) {
      const held = { ok: false, skipped: true, reason: "local_changed", walFile: wal.walFile };
      const sameFile = () => fileObj.path === targetPath && vault.getAbstractFileByPath(targetPath) === fileObj;
      if (!sameFile() || !meta.expectedSha256 || wal.prevSha256 !== meta.expectedSha256) return held;
      const latest = await readExistingBytes(fileObj);
      if (latest === null || await computeSha256(latest) !== meta.expectedSha256) return held;
      if (!sameFile() || (meta.canDelete && !meta.canDelete())) return held;
      if (typeof vault.trash !== "function" && typeof vault.delete !== "function") return held;
      meta.onDeleting?.(targetPath);
    }
    markInternalPath(targetPath);
    if (typeof vault.trash === "function") await vault.trash(fileObj, false);
    else if (typeof vault.delete === "function") await vault.delete(fileObj);
    return { ok: true, walFile: wal.walFile };
  }

  /**
   * Safe rename/move choke point (INV-1).
   */
  async function safeVaultRename(fileObj, targetPath, meta = {}) {
    if (!fileObj || !targetPath) return { ok: false };
    const existingTarget = vault?.getAbstractFileByPath?.(targetPath);
    if (existingTarget && existingTarget !== fileObj) {
      await recordPreImage(existingTarget, { op: "rename_displaced", reason: meta.reason || "rename", fileId: meta.fileId || null });
    }
    const parentDir = targetPath.includes("/") ? targetPath.slice(0, targetPath.lastIndexOf("/")) : "";
    if (parentDir) await ensureVaultFolder(parentDir);
    markInternalPath(fileObj.path);
    markInternalPath(targetPath);
    if (typeof app?.fileManager?.renameFile === "function") {
      await app.fileManager.renameFile(fileObj, targetPath);
    } else if (typeof vault?.rename === "function") {
      await vault.rename(fileObj, targetPath);
    }
    return { ok: true };
  }

  async function listSnapshots({ pathFilter = "", limit = 100 } = {}) {
    const entries = await readIndexEntries();
    const q = foldPath(String(pathFilter || "").trim());
    const filtered = q ? entries.filter((e) => foldPath(e.path || "").includes(q)) : entries;
    filtered.sort((a, b) => (Number(b.ts) || 0) - (Number(a.ts) || 0));
    return filtered.slice(0, Math.max(1, Number(limit) || 100));
  }

  async function readSnapshotBytes(walFile) {
    if (!walFile) return null;
    if (memoryBlobs.has(walFile)) return new Uint8Array(memoryBlobs.get(walFile));
    const adapter = getWritableAdapter();
    if (!adapter) return null;
    if (typeof adapter.readBinary === "function") {
      return toUint8(await adapter.readBinary(walFile));
    }
    if (typeof adapter.read === "function") {
      return toUint8(await adapter.read(walFile));
    }
    return null;
  }

  async function restoreSnapshot(entry, { targetPath = null } = {}) {
    if (!entry || !entry.walFile) throw makeWalError("INVALID_SNAPSHOT", "Некоректний знімок WAL.");
    const bytes = await readSnapshotBytes(entry.walFile);
    if (!bytes) throw makeWalError("SNAPSHOT_NOT_FOUND", "Файл знімка WAL не знайдено.");
    const destPath = canonicalizeRelPath(targetPath || entry.path);
    const isText = /\.(?:md|markdown|canvas|base|txt|json|ya?ml|csv)$/i.test(destPath);
    const payload = isText ? new TextDecoder("utf-8", { fatal: false, ignoreBOM: true }).decode(bytes) : bytes;
    // User-initiated Time Machine restore intentionally allows shrinking back to an earlier version (while snapshotting current state into WAL first!).
    return safeVaultWrite(destPath, payload, {
      op: "restore",
      reason: `wal_restore:${entry.walFile}`,
      fileId: entry.fileId || null,
      textFile: isText,
      allowShrink: true,
      forceWrite: true,
    });
  }

  return {
    resolveWalRoot,
    indexFilePath,
    recordPreImage,
    safeVaultWrite,
    safeVaultDelete,
    safeVaultRename,
    writeVisibleConflictCopy,
    listSnapshots,
    readSnapshotBytes,
    restoreSnapshot,
    pruneWalRetention,
  };
}

module.exports = {
  DEFAULT_MAX_AGE_MS,
  DEFAULT_MAX_TOTAL_BYTES,
  DEFAULT_MIN_CANVAS_SNAPSHOTS,
  sanitizeWalRelPath,
  buildVisibleConflictSiblingPath,
  createSafeVaultIo,
};
