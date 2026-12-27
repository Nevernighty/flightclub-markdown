"use strict";

const {
  canonicalizeRelPath,
  foldPath,
  isReservedSystemPath,
  isIgnoredLocalFile,
  flattenArchiveFileName,
  formatArchiveRunStamp,
  resolveArchiveBase,
} = require("./paths.cjs");

const DIRECTION_DIR_RE = /^[A-ZА-ЯІЇЄ]\s*-\s*\S/u;
const TEXT_NORM_EXT_RE = /\.(?:md|markdown|canvas|base|txt|yaml|yml|json|csv)$/i;
const MD_EXT_RE = /\.(?:md|markdown)$/i;
const LEGACY_PLATFORM_REL_RE = /^(?:(?:інше|інша|other)\/)?(?:(?:00\s+)?FlightClub Platform|00\s+FlightClub)(?:\/|$)/iu;
const LEGACY_ARCHIVE_REL_RE = /^(?:(?:інше|інша|other)\/)?(?:00\s+)?FlightClub Sync Archive(?:\/|$)/iu;
const CANONICAL_PLATFORM_BASES = [
  "інше/00 FlightClub Platform/",
  "00 FlightClub Platform/",
  "FlightClub Platform/",
  "other/00 FlightClub Platform/",
  "інше/00 FlightClub/",
  "00 FlightClub/",
  "other/00 FlightClub/",
];

function extractPlatformTail(relPath) {
  const clean = canonicalizeRelPath(String(relPath || ""));
  const match = /^(?:(?:інше|інша|other)\/)?(?:(?:00\s+)?FlightClub Platform|00\s+FlightClub)\/(.+)$/iu.exec(clean);
  return match ? match[1] : null;
}

function normalizeMdForCompare(rawText) {
  const norm = String(rawText || "").replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n");
  const match = /^---\n([\s\S]*?)\n---(?:\n|$)/.exec(norm);
  if (!match) return norm.trimEnd();
  const kept = match[1]
    .split("\n")
    .filter((line) => !/^\s*(?:site_url|drive_url|drive_id|share_url)\s*:/i.test(line));
  const body = norm.slice(match[0].length);
  if (kept.every((line) => !line.trim())) return body.replace(/^\n+/, "").trimEnd();
  return `---\n${kept.join("\n")}\n---\n${body}`.trimEnd();
}

function bytesEqual(a, b, isText, isMd = false) {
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
    const ta = dec.decode(u8a).replace(/\r\n?/g, "\n");
    const tb = dec.decode(u8b).replace(/\r\n?/g, "\n");
    if (ta === tb) return true;
    if (isMd && normalizeMdForCompare(ta) === normalizeMdForCompare(tb)) return true;
    return false;
  } catch {
    return false;
  }
}

function unwrapLegacyTarget(fullPath, legacyDir = "FlightClub") {
  const legacyClean = canonicalizeRelPath(legacyDir || "FlightClub");
  const legacyFoldPrefix = foldPath(legacyClean) + "/";
  let current = canonicalizeRelPath(fullPath);
  let depth = 0;
  while (legacyClean && foldPath(current).startsWith(legacyFoldPrefix)) {
    current = canonicalizeRelPath(current.slice(legacyClean.length + 1));
    depth++;
    if (depth > 16) break;
  }
  return { to: current, depth };
}

function isFileEntry(entry, TFile) {
  if (!entry || typeof entry.path !== "string") return false;
  return typeof TFile === "function" ? entry instanceof TFile : !Array.isArray(entry.children);
}

function isFolderEntry(entry, TFolder) {
  if (!entry || typeof entry.path !== "string") return false;
  return typeof TFolder === "function" ? entry instanceof TFolder : Array.isArray(entry.children);
}

function listFilesUnder(app, TFile, dirName) {
  const prefix = canonicalizeRelPath(dirName) + "/";
  const prefixFold = foldPath(prefix);
  const loaded = typeof app?.vault?.getAllLoadedFiles === "function" ? app.vault.getAllLoadedFiles() : [];
  return loaded.filter((entry) => {
    if (!isFileEntry(entry, TFile)) return false;
    const norm = canonicalizeRelPath(entry.path);
    return foldPath(norm).startsWith(prefixFold) && !isReservedSystemPath(norm) && !isIgnoredLocalFile(norm);
  });
}

function getAppJsonFlightClubFixes(app, legacyDir = "FlightClub") {
  const fixes = [];
  const legacyClean = canonicalizeRelPath(legacyDir || "FlightClub");
  const legacyFold = foldPath(legacyClean);
  const check = (key) => {
    try {
      const val = typeof app?.vault?.getConfig === "function" ? app.vault.getConfig(key) : null;
      if (typeof val !== "string" || !val.trim()) return;
      const clean = canonicalizeRelPath(val);
      const folded = foldPath(clean);
      if (folded === legacyFold || folded.startsWith(legacyFold + "/")) {
        const next = folded === legacyFold ? "" : unwrapLegacyTarget(clean, legacyClean).to;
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
  const legacyClean = canonicalizeRelPath(legacyDir || "FlightClub");
  const legacyFold = foldPath(legacyClean);
  const legacyFiles = listFilesUnder(app, TFile, legacyClean);
  const remoteFolds = new Set(
    (remoteFiles || [])
      .map((f) => canonicalizeRelPath(f?.path || ""))
      .filter((p) => p && !foldPath(p).startsWith(legacyFold + "/") && foldPath(p) !== legacyFold)
      .map((p) => foldPath(p)),
  );
  const loaded = typeof app?.vault?.getAllLoadedFiles === "function" ? app.vault.getAllLoadedFiles() : [];
  const rootFileFolds = new Set();
  for (const entry of loaded) {
    if (!isFileEntry(entry, TFile)) continue;
    const norm = canonicalizeRelPath(entry.path);
    if (!foldPath(norm).startsWith(legacyFold + "/")) rootFileFolds.add(foldPath(norm));
  }

  let overlappingRootCount = 0;
  let mirrorsCanonical = false;
  for (const file of legacyFiles) {
    const { to: rel } = unwrapLegacyTarget(file.path, legacyClean);
    if (!rel) continue;
    const relFold = foldPath(rel);
    if (rootFileFolds.has(relFold)) overlappingRootCount++;
    if (remoteFolds.has(relFold) || DIRECTION_DIR_RE.test(rel.split("/")[0] || "")) mirrorsCanonical = true;
    const platformTail = extractPlatformTail(rel);
    if (platformTail) {
      mirrorsCanonical = true;
      if (!rootFileFolds.has(relFold)) {
        const tailMatchedAtRoot = CANONICAL_PLATFORM_BASES.some((base) => rootFileFolds.has(foldPath(base + platformTail)));
        if (tailMatchedAtRoot) overlappingRootCount++;
      }
    }
  }

  const appJsonFixes = getAppJsonFlightClubFixes(app, legacyClean);
  const appJsonNeedsFix = appJsonFixes.length > 0;
  const pinnedFlightClub = foldPath(cleanRoot) === legacyFold;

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

async function planRootMigration({
  app,
  TFile,
  TFolder,
  remoteFiles = [],
  legacyDir = "FlightClub",
  archiveBase = null,
  archiveDir = null,
} = {}) {
  const legacyClean = canonicalizeRelPath(legacyDir || "FlightClub");
  const legacyFold = foldPath(legacyClean);
  const resolvedArchiveDir = archiveDir
    ? canonicalizeRelPath(archiveDir)
    : `${canonicalizeRelPath(archiveBase || resolveArchiveBase(app))}/root-migration`;
  const stamp = formatArchiveRunStamp();

  const loaded = typeof app?.vault?.getAllLoadedFiles === "function" ? app.vault.getAllLoadedFiles() : [];
  const rootEntryByFold = new Map();
  const rootFileFolds = new Set();
  const usedArchiveFolds = new Set();
  for (const entry of loaded) {
    if (!entry || typeof entry.path !== "string") continue;
    const norm = canonicalizeRelPath(entry.path);
    const key = foldPath(norm);
    usedArchiveFolds.add(key);
    if (key === legacyFold || key.startsWith(legacyFold + "/")) continue;
    const isFile = isFileEntry(entry, TFile);
    const isFolder = !isFile && isFolderEntry(entry, TFolder);
    if (!rootEntryByFold.has(key)) {
      rootEntryByFold.set(key, { entry, path: norm, isFile, isFolder });
    }
    if (isFile) rootFileFolds.add(key);
  }

  const allocateArchivePath = (relTarget) => {
    const baseFlat = flattenArchiveFileName(relTarget);
    const dotIdx = baseFlat.lastIndexOf(".");
    const hasExt = dotIdx > 0 && baseFlat.length - dotIdx <= 16;
    const stem = hasExt ? baseFlat.slice(0, dotIdx) : baseFlat;
    const ext = hasExt ? baseFlat.slice(dotIdx) : "";
    for (let suffix = 1; ; suffix++) {
      const fileName = suffix === 1 ? baseFlat : `${stem} - ${suffix}${ext}`;
      const candidate = `${resolvedArchiveDir}/${stamp}/${fileName}`;
      const key = foldPath(candidate);
      if (!usedArchiveFolds.has(key)) {
        usedArchiveFolds.add(key);
        return candidate;
      }
    }
  };

  const legacyFiles = listFilesUnder(app, TFile, legacyClean)
    .map((fileObj) => {
      const from = canonicalizeRelPath(fileObj.path);
      const { to, depth } = unwrapLegacyTarget(from, legacyClean);
      return { fileObj, from, to, depth };
    })
    .sort((a, b) => a.depth - b.depth || a.from.localeCompare(b.from));

  const moves = [];
  const duplicateRemovals = [];
  const conflictArchives = [];
  const plannedMovesByFold = new Map();
  const plannedFolderFolds = new Set();

  const remoteByFold = new Map();
  for (const rf of remoteFiles || []) {
    if (rf?.path) remoteByFold.set(foldPath(canonicalizeRelPath(rf.path)), rf);
  }

  const hasParentFileCollision = (targetRel) => {
    const parts = targetRel.split("/").slice(0, -1);
    for (let i = 1; i <= parts.length; i++) {
      const parentFold = foldPath(parts.slice(0, i).join("/"));
      if (rootFileFolds.has(parentFold) || plannedMovesByFold.has(parentFold)) return true;
    }
    return false;
  };

  for (const { fileObj, from, to } of legacyFiles) {
    if (!to) continue;
    const toFold = foldPath(to);
    const isText = TEXT_NORM_EXT_RE.test(to);
    const isMd = MD_EXT_RE.test(to);

    if (isReservedSystemPath(to)) {
      const isLegacyPlatform = LEGACY_PLATFORM_REL_RE.test(to);
      const isLegacyArchive = !isLegacyPlatform && LEGACY_ARCHIVE_REL_RE.test(to);
      if (!isLegacyPlatform && !isLegacyArchive) continue;

      let existingRootMatch = rootEntryByFold.get(toFold) || null;
      if (!existingRootMatch && isLegacyPlatform) {
        const tail = extractPlatformTail(to);
        if (tail) {
          for (const base of CANONICAL_PLATFORM_BASES) {
            const candidateHit = rootEntryByFold.get(foldPath(base + tail));
            if (candidateHit?.isFile) {
              existingRootMatch = candidateHit;
              break;
            }
          }
        }
      }

      if (existingRootMatch?.isFile) {
        let legacyBytes = null;
        let rootBytes = null;
        try {
          legacyBytes = await app.vault.readBinary(fileObj);
          rootBytes = await app.vault.readBinary(existingRootMatch.entry);
        } catch {}
        if (legacyBytes && rootBytes && bytesEqual(legacyBytes, rootBytes, isText, isMd)) {
          duplicateRemovals.push({ path: from, rootPath: existingRootMatch.path });
        } else {
          conflictArchives.push({
            from,
            to: existingRootMatch.path,
            keep: "root",
            archivePath: allocateArchivePath(to),
            reason: isLegacyPlatform ? "legacy_platform_divergent" : "legacy_archive_divergent",
          });
        }
      } else {
        conflictArchives.push({
          from,
          to: null,
          keep: "root",
          archivePath: allocateArchivePath(to),
          reason: isLegacyPlatform ? "legacy_platform_archived" : "legacy_archive_archived",
        });
      }
      continue;
    }

    // Guard against moving a file into a path where an ancestor segment is already a file!
    if (hasParentFileCollision(to)) {
      conflictArchives.push({
        from,
        to,
        keep: "root",
        archivePath: allocateArchivePath(to),
        reason: "parent_is_file_collision",
      });
      continue;
    }

    // Case-folded check against ALL existing root files & folders (Windows/macOS collision safe!).
    let rootHit = rootEntryByFold.get(toFold) || null;
    if (!rootHit) {
      const direct = app?.vault?.getAbstractFileByPath?.(to);
      if (direct) {
        const isFile = isFileEntry(direct, TFile);
        const isFolder = !isFile && isFolderEntry(direct, TFolder);
        rootHit = { entry: direct, path: canonicalizeRelPath(direct.path), isFile, isFolder };
        rootEntryByFold.set(toFold, rootHit);
      }
    }

    if (rootHit) {
      // Folder-vs-file collision: cannot rename a file onto an existing folder!
      if (rootHit.isFolder || !rootHit.isFile) {
        conflictArchives.push({
          from,
          to: rootHit.path,
          keep: "root",
          archivePath: allocateArchivePath(to),
          reason: "folder_vs_file_collision",
        });
        continue;
      }

      let legacyBytes = null;
      let rootBytes = null;
      try {
        legacyBytes = await app.vault.readBinary(fileObj);
        rootBytes = await app.vault.readBinary(rootHit.entry);
      } catch {}

      if (legacyBytes && rootBytes && bytesEqual(legacyBytes, rootBytes, isText, isMd)) {
        duplicateRemovals.push({ path: from, rootPath: rootHit.path });
      } else {
        const remote = remoteByFold.get(toFold) || null;
        const legacyMtime = fileObj.stat?.mtime || 0;
        const rootMtime = rootHit.entry.stat?.mtime || 0;
        const preferLegacy = Boolean(!remote && legacyMtime > rootMtime + 5_000);
        conflictArchives.push({
          from,
          to: rootHit.path,
          keep: preferLegacy ? "legacy" : "root",
          archivePath: allocateArchivePath(to),
          reason: "divergent_root_and_legacy",
        });
      }
      continue;
    }

    // Check if this unwrapped target collides with a folder already needed by an earlier planned move!
    if (plannedFolderFolds.has(toFold)) {
      conflictArchives.push({
        from,
        to,
        keep: "root",
        archivePath: allocateArchivePath(to),
        reason: "folder_vs_file_collision",
      });
      continue;
    }

    // Check if an earlier (shallower) legacy file already claimed the same case-folded root target (e.g. FlightClub/A.md vs FlightClub/FlightClub/A.md or Case.md vs case.md)!
    const prevPlanned = plannedMovesByFold.get(toFold);
    if (prevPlanned) {
      let legacyBytes = null;
      let prevBytes = null;
      try {
        legacyBytes = await app.vault.readBinary(fileObj);
        prevBytes = await app.vault.readBinary(prevPlanned.fileObj);
      } catch {}
      if (legacyBytes && prevBytes && bytesEqual(legacyBytes, prevBytes, isText, isMd)) {
        duplicateRemovals.push({ path: from, rootPath: prevPlanned.to });
      } else {
        conflictArchives.push({
          from,
          to: prevPlanned.to,
          keep: "root",
          archivePath: allocateArchivePath(to),
          reason: "nested_legacy_duplicate",
        });
      }
      continue;
    }

    moves.push({ from, to });
    plannedMovesByFold.set(toFold, { from, to, fileObj });
    const parts = to.split("/").slice(0, -1);
    for (let i = 1; i <= parts.length; i++) {
      plannedFolderFolds.add(foldPath(parts.slice(0, i).join("/")));
    }
  }

  const appJsonFixes = getAppJsonFlightClubFixes(app, legacyClean);
  return {
    legacyDir: legacyClean,
    archiveDir: resolvedArchiveDir,
    runStamp: stamp,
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
    if (existing) {
      if (isFolderEntry(existing, TFolder)) continue;
      throw new Error(`Parent path collides with existing file: ${dir}`);
    }
    markInternalPath(dir);
    try { await app.vault.createFolder(dir); } catch {}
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
  const partialErrors = [];
  const pushError = (step, from, to, err) => {
    const msg = err?.message || String(err);
    partialErrors.push({ step, from: from || null, to: to || null, path: from || to || null, error: msg, message: msg });
  };

  const total = (plan?.moves?.length || 0) + (plan?.duplicateRemovals?.length || 0) + (plan?.conflictArchives?.length || 0);
  let done = 0;

  // 1) Move unique files from FlightClub/* -> root using atomic vault.rename (ZERO wikilink byte rewrites!).
  for (const item of plan?.moves || []) {
    try {
      const src = app?.vault?.getAbstractFileByPath?.(item.from);
      if (!src) continue;
      const existingAtDst = app?.vault?.getAbstractFileByPath?.(item.to);
      if (existingAtDst) {
        throw new Error(`Destination already exists: ${item.to}`);
      }
      await ensureParentFolders(app, TFolder, item.to, markInternalPath);
      markInternalPath(item.from);
      markInternalPath(item.to);
      await app.vault.rename(src, item.to);
      moved++;
    } catch (err) {
      pushError("move", item.from, item.to, err);
    } finally {
      onProgress(++done, total, item.to);
    }
  }

  // 2) Trash byte-equal duplicates inside FlightClub/*.
  for (const item of plan?.duplicateRemovals || []) {
    try {
      const src = app?.vault?.getAbstractFileByPath?.(item.path);
      if (!src) continue;
      markInternalPath(item.path);
      if (typeof app?.vault?.trash === "function") await app.vault.trash(src, false);
      else await app.vault.delete(src);
      removedDuplicates++;
    } catch (err) {
      pushError("duplicate_remove", item.path, item.rootPath || null, err);
    } finally {
      onProgress(++done, total, item.path);
    }
  }

  // 3) Archive divergent copies & collisions flattened into <archiveBase>/root-migration/<stamp>/ (ZERO data loss).
  for (const item of plan?.conflictArchives || []) {
    try {
      const src = app?.vault?.getAbstractFileByPath?.(item.from);
      const dst = item.to ? app?.vault?.getAbstractFileByPath?.(item.to) : null;
      const dstIsFile = dst && isFileEntry(dst, TFile);
      if (!src) continue;
      await ensureParentFolders(app, TFolder, item.archivePath, markInternalPath);
      if (item.keep === "legacy" && dstIsFile) {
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
      pushError("archive_conflict", item.from, item.to || item.archivePath, err);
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
      pushError("app_json", fix.key, fix.to, err);
    }
  }

  // 5) Prune empty folders bottom-up inside legacyDir (even on partial error, prune every truly empty subfolder;
  //    remove legacyDir itself ONLY if 0 files remain inside it!).
  try {
    const remainingFiles = listFilesUnder(app, TFile, legacyDir);
    const remainingFolds = remainingFiles.map((f) => foldPath(canonicalizeRelPath(f.path)));
    const loaded = typeof app?.vault?.getAllLoadedFiles === "function" ? app.vault.getAllLoadedFiles() : [];
    const legacyFold = foldPath(legacyDir);
    const dirs = loaded
      .filter((e) => {
        if (!isFolderEntry(e, TFolder)) return false;
        const f = foldPath(canonicalizeRelPath(e.path));
        return f === legacyFold || f.startsWith(legacyFold + "/");
      })
      .sort((a, b) => b.path.split("/").length - a.path.split("/").length);
    const removedDirFolds = new Set();
    for (const dirObj of dirs) {
      const dirFold = foldPath(canonicalizeRelPath(dirObj.path));
      if (remainingFolds.some((rf) => rf.startsWith(dirFold + "/"))) continue;
      if (Array.isArray(dirObj.children) && dirObj.children.some((c) => c && !removedDirFolds.has(foldPath(canonicalizeRelPath(c.path))))) continue;
      try {
        markInternalPath(dirObj.path);
        if (typeof app?.vault?.trash === "function") await app.vault.trash(dirObj, false);
        else if (typeof app?.vault?.delete === "function") await app.vault.delete(dirObj);
        removedDirFolds.add(dirFold);
        if (dirFold === legacyFold) prunedLegacyDir = true;
      } catch (dirErr) {
        pushError("prune_legacy_dir", dirObj.path, null, dirErr);
      }
    }
  } catch (err) {
    pushError("prune_legacy_dir", legacyDir, null, err);
  }

  return {
    ok: partialErrors.length === 0,
    partialErrors,
    errors: partialErrors,
    moved,
    removedDuplicates,
    archivedConflicts,
    prunedLegacyDir,
    appJsonUpdated,
  };
}

module.exports = {
  detectLegacyRootState,
  planRootMigration,
  executeRootMigration,
  unwrapLegacyTarget,
};
