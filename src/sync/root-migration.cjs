"use strict";

const { canonicalizeRelPath, foldPath, isReservedSystemPath, isIgnoredLocalFile } = require("./paths.cjs");

const DIRECTION_DIR_RE = /^[A-ZА-ЯІЇЄ]\s*-\s*\S/u;
const TEXT_NORM_EXT_RE = /\.(?:md|markdown|canvas|base|txt|yaml|yml|json|csv)$/i;

function bytesEqual(a, b, isText) {
  const u8a = a instanceof Uint8Array ? a : new Uint8Array(a || 0);
  const u8b = b instanceof Uint8Array ? b : new Uint8Array(b || 0);
  if (u8a.byteLength === u8b.byteLength) {
    let same = true;
    for (let i = 0; i < u8a.byteLength; i++) {
      if (u8a[i] !== u8b[i]) { same = false; break; }
    }
    if (same) return true;
  }
  if (!isText) return false;
  try {
    const dec = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
    return dec.decode(u8a).replace(/\r\n?/g, "\n") === dec.decode(u8b).replace(/\r\n?/g, "\n");
  } catch {
    return false;
  }
}

function listFilesUnder(app, TFile, dirName) {
  const prefix = canonicalizeRelPath(dirName) + "/";
  const prefixFold = foldPath(prefix);
  const loaded = typeof app?.vault?.getAllLoadedFiles === "function" ? app.vault.getAllLoadedFiles() : [];
  return loaded.filter((entry) => {
    const isFile = typeof TFile === "function" ? entry instanceof TFile : (entry && !Array.isArray(entry.children) && typeof entry.path === "string");
    if (!isFile) return false;
    const norm = canonicalizeRelPath(entry.path);
    return foldPath(norm).startsWith(prefixFold) && !isReservedSystemPath(norm) && !isIgnoredLocalFile(norm);
  });
}

function getAppJsonFlightClubFixes(app, legacyDir = "FlightClub") {
  const fixes = [];
  const legacyFold = foldPath(canonicalizeRelPath(legacyDir));
  const check = (key) => {
    try {
      const val = typeof app?.vault?.getConfig === "function" ? app.vault.getConfig(key) : null;
      if (typeof val !== "string" || !val.trim()) return;
      const clean = canonicalizeRelPath(val);
      const folded = foldPath(clean);
      if (folded === legacyFold || folded.startsWith(legacyFold + "/")) {
        const next = folded === legacyFold ? "" : clean.slice(legacyDir.length + 1);
        fixes.push({ key, from: val, to: next });
      }
    } catch {}
  };
  check("newFileFolderPath");
  check("attachmentFolderPath");
  // When moving newFileFolderPath out of FlightClub back to vault root "", also switch newFileLocation -> "root" if it was "folder".
  const fixesNewFileToRoot = fixes.some((f) => f.key === "newFileFolderPath" && f.to === "");
  if (fixesNewFileToRoot) {
    try {
      const loc = typeof app?.vault?.getConfig === "function" ? app.vault.getConfig("newFileLocation") : null;
      if (loc === "folder") {
        fixes.push({ key: "newFileLocation", from: "folder", to: "root" });
      }
    } catch {}
  }
  return fixes;
}

function detectLegacyRootState({ app, TFile, localVaultRoot = "", remoteFiles = [], legacyDir = "FlightClub" } = {}) {
  const cleanRoot = canonicalizeRelPath(String(localVaultRoot || ""));
  const legacyFiles = listFilesUnder(app, TFile, legacyDir);
  const remoteFolds = new Set((remoteFiles || []).map((f) => foldPath(canonicalizeRelPath(f?.path || ""))).filter(Boolean));
  const loaded = typeof app?.vault?.getAllLoadedFiles === "function" ? app.vault.getAllLoadedFiles() : [];
  const rootFileFolds = new Set();
  for (const entry of loaded) {
    const isFile = typeof TFile === "function" ? entry instanceof TFile : (entry && !Array.isArray(entry.children) && typeof entry.path === "string");
    if (!isFile) continue;
    const norm = canonicalizeRelPath(entry.path);
    if (!foldPath(norm).startsWith(foldPath(legacyDir) + "/")) rootFileFolds.add(foldPath(norm));
  }

  let overlappingRootCount = 0;
  let mirrorsCanonical = false;
  for (const file of legacyFiles) {
    const rel = canonicalizeRelPath(file.path).slice(legacyDir.length + 1);
    const relFold = foldPath(rel);
    if (rootFileFolds.has(relFold)) overlappingRootCount++;
    if (remoteFolds.has(relFold) || DIRECTION_DIR_RE.test(rel.split("/")[0] || "")) mirrorsCanonical = true;
  }

  const appJsonFixes = getAppJsonFlightClubFixes(app, legacyDir);
  const appJsonNeedsFix = appJsonFixes.length > 0;
  const pinnedFlightClub = foldPath(cleanRoot) === foldPath(legacyDir);

  let reason = null;
  if (pinnedFlightClub) reason = "pinned_flightclub";
  else if (legacyFiles.length > 0 && (mirrorsCanonical || overlappingRootCount > 0)) reason = "duplicate_flightclub_folder";
  else if (appJsonNeedsFix) reason = "app_json_paths";

  return {
    needsMigration: Boolean(reason),
    reason,
    legacyFileCount: legacyFiles.length,
    overlappingRootCount,
    appJsonNeedsFix,
  };
}

async function planRootMigration({ app, TFile, remoteFiles = [], legacyDir = "FlightClub", archiveDir = "FlightClub Sync Archive/root-migration" } = {}) {
  const legacyFiles = listFilesUnder(app, TFile, legacyDir);
  const moves = [];
  const duplicateRemovals = [];
  const conflictArchives = [];
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");

  const remoteByFold = new Map();
  for (const rf of remoteFiles || []) {
    if (rf?.path) remoteByFold.set(foldPath(canonicalizeRelPath(rf.path)), rf);
  }

  for (const fileObj of legacyFiles) {
    const from = canonicalizeRelPath(fileObj.path);
    const to = from.slice(legacyDir.length + 1);
    if (!to || isReservedSystemPath(to)) continue;
    const rootExisting = app?.vault?.getAbstractFileByPath?.(to);
    const rootIsFile = rootExisting && (typeof TFile === "function" ? rootExisting instanceof TFile : !Array.isArray(rootExisting.children));

    if (!rootIsFile) {
      moves.push({ from, to });
      continue;
    }

    const isText = TEXT_NORM_EXT_RE.test(to);
    let legacyBytes = null;
    let rootBytes = null;
    try {
      legacyBytes = await app.vault.readBinary(fileObj);
      rootBytes = await app.vault.readBinary(rootExisting);
    } catch {}

    if (legacyBytes && rootBytes && bytesEqual(legacyBytes, rootBytes, isText)) {
      duplicateRemovals.push({ path: from, rootPath: to });
    } else {
      // Keep root file intact by default and archive legacy copy so ZERO bytes are ever lost.
      const remote = remoteByFold.get(foldPath(to)) || null;
      const legacyMtime = fileObj.stat?.mtime || 0;
      const rootMtime = rootExisting.stat?.mtime || 0;
      const preferLegacy = Boolean(!remote && legacyMtime > rootMtime + 5_000);
      conflictArchives.push({
        from,
        to,
        keep: preferLegacy ? "legacy" : "root",
        archivePath: `${canonicalizeRelPath(archiveDir)}/${stamp}/${to}`,
        reason: "divergent_root_and_legacy",
      });
    }
  }

  const appJsonFixes = getAppJsonFlightClubFixes(app, legacyDir);
  return {
    legacyDir: canonicalizeRelPath(legacyDir),
    moves,
    duplicateRemovals,
    conflictArchives,
    appJsonFixes,
    totalFiles: legacyFiles.length,
    safe: true,
  };
}

async function ensureParentFolders(app, TFolder, targetPath, markInternalPath) {
  const parts = canonicalizeRelPath(targetPath).split("/").slice(0, -1);
  for (let i = 1; i <= parts.length; i++) {
    const dir = parts.slice(0, i).join("/");
    const existing = app?.vault?.getAbstractFileByPath?.(dir);
    const isFolder = existing && (typeof TFolder === "function" ? existing instanceof TFolder : Array.isArray(existing.children));
    if (!isFolder) {
      markInternalPath(dir);
      try { await app.vault.createFolder(dir); } catch {}
    }
  }
}

async function executeRootMigration({
  app,
  TFile,
  TFolder,
  plan,
  markInternalPath = () => {},
  onProgress = () => {},
} = {}) {
  const legacyDir = canonicalizeRelPath(plan?.legacyDir || "FlightClub");
  let moved = 0;
  let removedDuplicates = 0;
  let archivedConflicts = 0;
  let prunedLegacyDir = false;
  let appJsonUpdated = false;
  const errors = [];

  const total = (plan?.moves?.length || 0) + (plan?.duplicateRemovals?.length || 0) + (plan?.conflictArchives?.length || 0);
  let done = 0;

  // 1) Move unique files from FlightClub/* -> root using fileManager.renameFile (preserves wikilinks).
  for (const item of plan?.moves || []) {
    try {
      const src = app?.vault?.getAbstractFileByPath?.(item.from);
      if (!src) { done++; continue; }
      await ensureParentFolders(app, TFolder, item.to, markInternalPath);
      markInternalPath(item.from);
      markInternalPath(item.to);
      if (typeof app?.fileManager?.renameFile === "function") await app.fileManager.renameFile(src, item.to);
      else await app.vault.rename(src, item.to);
      moved++;
    } catch (err) {
      errors.push({ step: "move", path: item.from, message: err?.message || String(err) });
    } finally {
      onProgress(++done, total, item.to);
    }
  }

  // 2) Trash byte-equal duplicates inside FlightClub/*.
  for (const item of plan?.duplicateRemovals || []) {
    try {
      const src = app?.vault?.getAbstractFileByPath?.(item.path);
      if (!src) { done++; continue; }
      markInternalPath(item.path);
      if (typeof app?.vault?.trash === "function") await app.vault.trash(src, false);
      else await app.vault.delete(src);
      removedDuplicates++;
    } catch (err) {
      errors.push({ step: "duplicate_remove", path: item.path, message: err?.message || String(err) });
    } finally {
      onProgress(++done, total, item.path);
    }
  }

  // 3) Archive divergent copies (ZERO data loss).
  for (const item of plan?.conflictArchives || []) {
    try {
      const src = app?.vault?.getAbstractFileByPath?.(item.from);
      const dst = app?.vault?.getAbstractFileByPath?.(item.to);
      if (!src) { done++; continue; }
      await ensureParentFolders(app, TFolder, item.archivePath, markInternalPath);
      if (item.keep === "legacy" && dst) {
        const dstBytes = await app.vault.readBinary(dst);
        markInternalPath(item.archivePath);
        await app.vault.createBinary(item.archivePath, dstBytes);
        const srcBytes = await app.vault.readBinary(src);
        markInternalPath(item.to);
        await app.vault.modifyBinary(dst, srcBytes);
        markInternalPath(item.from);
        if (typeof app?.vault?.trash === "function") await app.vault.trash(src, false);
        else await app.vault.delete(src);
      } else {
        const srcBytes = await app.vault.readBinary(src);
        markInternalPath(item.archivePath);
        await app.vault.createBinary(item.archivePath, srcBytes);
        markInternalPath(item.from);
        if (typeof app?.vault?.trash === "function") await app.vault.trash(src, false);
        else await app.vault.delete(src);
      }
      archivedConflicts++;
    } catch (err) {
      errors.push({ step: "archive_conflict", path: item.from, message: err?.message || String(err) });
    } finally {
      onProgress(++done, total, item.from);
    }
  }

  // 4) Fix app.json newFileFolderPath / attachmentFolderPath away from FlightClub/.
  for (const fix of plan?.appJsonFixes || []) {
    try {
      if (typeof app?.vault?.setConfig === "function") {
        app.vault.setConfig(fix.key, fix.to);
        appJsonUpdated = true;
      }
    } catch (err) {
      errors.push({ step: "app_json", path: fix.key, message: err?.message || String(err) });
    }
  }

  // 5) Prune empty folders bottom-up inside legacyDir, removing legacyDir ONLY if 100% empty!
  try {
    const remainingFiles = listFilesUnder(app, TFile, legacyDir);
    if (remainingFiles.length === 0) {
      const loaded = typeof app?.vault?.getAllLoadedFiles === "function" ? app.vault.getAllLoadedFiles() : [];
      const legacyFold = foldPath(legacyDir);
      const dirs = loaded
        .filter((e) => {
          const isFolder = typeof TFolder === "function" ? e instanceof TFolder : Array.isArray(e?.children);
          if (!isFolder) return false;
          const f = foldPath(canonicalizeRelPath(e.path));
          return f === legacyFold || f.startsWith(legacyFold + "/");
        })
        .sort((a, b) => b.path.split("/").length - a.path.split("/").length);
      for (const dirObj of dirs) {
        if (Array.isArray(dirObj.children) && dirObj.children.length > 0) continue;
        markInternalPath(dirObj.path);
        if (typeof app?.vault?.trash === "function") await app.vault.trash(dirObj, false);
        else if (typeof app?.vault?.delete === "function") await app.vault.delete(dirObj);
        if (foldPath(canonicalizeRelPath(dirObj.path)) === legacyFold) prunedLegacyDir = true;
      }
    }
  } catch (err) {
    errors.push({ step: "prune_legacy_dir", path: legacyDir, message: err?.message || String(err) });
  }

  return {
    ok: errors.length === 0,
    moved,
    removedDuplicates,
    archivedConflicts,
    prunedLegacyDir,
    appJsonUpdated,
    errors,
  };
}

module.exports = {
  detectLegacyRootState,
  planRootMigration,
  executeRootMigration,
};
