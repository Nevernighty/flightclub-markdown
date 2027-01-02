"use strict";
// FlightClub Markdown · 1-click resolvers for delete & structure conflicts inside SyncReviewModal.
// Pure browser-safe JS (zero Node built-ins or unsafe DOM APIs) for Desktop + Mobile compliance.
// Every vault mutation/deletion routes through plugin.safeVaultIo (WAL pre-image + SHA-256 verification).

const DELETE_CONFLICT_REASONS = Object.freeze([
  "remote_delete_local_edits",
  "pending_delete_confirm",
  "trash_remote_edited",
]);

const DRIVE_BINDING_KEYS_RE = /^(drive_url|site_url|drive_id)[ \t]*:(.*)$/i;
const DRIVE_ID_RE = /^[A-Za-z0-9_-]{3,200}$/;

function foldPath(value) {
  return String(value || "").replace(/\\/g, "/").replace(/^\/+|\/+$/g, "").normalize("NFC").toLowerCase();
}

function isSameOrAncestorFolder(folderPath, filePath) {
  const dir = foldPath(folderPath);
  const file = foldPath(filePath);
  if (!dir || !file) return false;
  return file === dir || file.startsWith(dir + "/");
}

function isStaleDriveValue(rawValue, staleFileId) {
  const val = String(rawValue || "").trim().replace(/^["']|["']$/g, "").trim();
  if (!val) return true;
  if (staleFileId && val.includes(staleFileId)) return true;
  if (/^https?:\/\/(?:docs|drive)\.google\.com\/(?:document|file)\/d\/[A-Za-z0-9_-]{3,200}/i.test(val)) return true;
  if (/^https?:\/\/[^/\s]+\/vault\?(?:[^#\s]*&)?file=[A-Za-z0-9_-]{3,200}/i.test(val)) return true;
  if (!staleFileId && DRIVE_ID_RE.test(val)) return true;
  return false;
}

/**
 * Removes stale Drive binding properties (`drive_url`, `site_url`, `drive_id`) from YAML frontmatter
 * while preserving all other frontmatter keys, comments, line endings, and note body intact.
 */
function stripStaleDriveFrontmatter(rawText, staleFileId = "") {
  if (typeof rawText !== "string" || !rawText) {
    return { text: String(rawText ?? ""), changed: false, removedKeys: [] };
  }
  const hasBom = rawText.startsWith("\uFEFF");
  const withoutBom = hasBom ? rawText.slice(1) : rawText;
  const eol = withoutBom.includes("\r\n") ? "\r\n" : "\n";
  const norm = withoutBom.replace(/\r\n?/g, "\n");
  const match = /^---[ \t]*\n([\s\S]*?)\n(---|\.\.\.)[ \t]*(?:\n|$)/.exec(norm);
  if (!match) {
    return { text: rawText, changed: false, removedKeys: [] };
  }

  const yamlLines = match[1].split("\n");
  const closeDelim = match[2];
  const body = norm.slice(match[0].length);
  const keptLines = [];
  const removedKeys = [];
  const targetId = String(staleFileId || "").trim();

  for (let i = 0; i < yamlLines.length; i++) {
    const line = yamlLines[i];
    const keyMatch = DRIVE_BINDING_KEYS_RE.exec(line);
    if (keyMatch) {
      const key = keyMatch[1].toLowerCase();
      let combinedVal = keyMatch[2] || "";
      let endIdx = i;
      while (endIdx + 1 < yamlLines.length && /^[ \t]+\S/.test(yamlLines[endIdx + 1])) {
        combinedVal += "\n" + yamlLines[endIdx + 1];
        endIdx++;
      }
      const shouldStrip = key === "drive_id"
        ? (!targetId || combinedVal.includes(targetId) || DRIVE_ID_RE.test(combinedVal.trim().replace(/^["']|["']$/g, "")))
        : isStaleDriveValue(combinedVal, targetId);
      if (shouldStrip) {
        removedKeys.push(key);
        i = endIdx;
        continue;
      }
    }
    keptLines.push(line);
  }

  if (removedKeys.length === 0) {
    return { text: rawText, changed: false, removedKeys: [] };
  }

  const hasRemainingContent = keptLines.some((l) => l.trim().length > 0);
  let rebuilt;
  if (!hasRemainingContent) {
    rebuilt = body.replace(/^\n/, "");
  } else {
    const hasTrailingNewline = match[0].endsWith("\n");
    rebuilt = `---\n${keptLines.join("\n")}\n${closeDelim}${hasTrailingNewline ? "\n" : ""}${body}`;
  }
  const withEol = eol === "\r\n" ? rebuilt.replace(/\n/g, "\r\n") : rebuilt;
  return {
    text: (hasBom ? "\uFEFF" : "") + withEol,
    changed: true,
    removedKeys,
  };
}

async function computeSha256(bytes, driveSyncModule) {
  if (driveSyncModule && typeof driveSyncModule.hashBytes === "function") {
    return driveSyncModule.hashBytes(bytes);
  }
  const u8 = bytes instanceof Uint8Array
    ? bytes
    : bytes instanceof ArrayBuffer
      ? new Uint8Array(bytes)
      : new Uint8Array(bytes?.buffer || bytes || 0, bytes?.byteOffset || 0, bytes?.byteLength || 0);
  if (typeof crypto !== "undefined" && crypto?.subtle?.digest) {
    const digest = await crypto.subtle.digest("SHA-256", u8);
    return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
  }
  return "";
}

async function purgeTrackingState(plugin, entry, { clearPendingFolderDelete = false } = {}) {
  const path = String(entry?.path || "");
  const pathKey = foldPath(path);
  const fileId = String(entry?.fileId || "").trim();
  const deleteIds = new Set();

  if (fileId) deleteIds.add(fileId);
  if (plugin.driveFiles && typeof plugin.driveFiles.get === "function") {
    const row = plugin.driveFiles.get(path);
    if (row?.fileId && row.kind !== "platform") deleteIds.add(String(row.fileId));
    plugin.driveFiles.delete(path);
    if (pathKey && typeof plugin.driveFiles.entries === "function") {
      for (const [k, v] of [...plugin.driveFiles.entries()]) {
        if (foldPath(k) === pathKey) {
          if (v?.fileId && v.kind !== "platform") deleteIds.add(String(v.fileId));
          plugin.driveFiles.delete(k);
        }
      }
    }
  }

  if (Array.isArray(plugin.pendingDriveDeletes)) {
    plugin.pendingDriveDeletes = plugin.pendingDriveDeletes.filter((item) => {
      if (!item) return false;
      if (fileId && item.fileId === fileId) return false;
      if (pathKey && foldPath(item.path) === pathKey) return false;
      return true;
    });
  }

  if (clearPendingFolderDelete && Array.isArray(plugin.pendingFolderOps) && pathKey) {
    plugin.pendingFolderOps = plugin.pendingFolderOps.filter((op) => {
      if (!op || op.kind !== "delete_folder") return true;
      return !isSameOrAncestorFolder(op.path, path);
    });
  }

  plugin.dirtyDriveFiles?.delete?.(path);
  plugin.lastLocalModifyAt?.delete?.(path);
  plugin._lastSyncedManifestSig = "";
  plugin.invalidateDriveStructureCaches?.();

  if (deleteIds.size > 0 && typeof plugin.ensureVaultStateStoreForRoot === "function") {
    const store = plugin.ensureVaultStateStoreForRoot();
    if (store && typeof store.commitBatch === "function") {
      const localCount = typeof plugin.countLocalDriveDiskFiles === "function"
        ? plugin.countLocalDriveDiskFiles()
        : undefined;
      await store.commitBatch({
        deleteIds: [...deleteIds],
        ...(typeof localCount === "number" ? { localFileCount: localCount } : {}),
      }).catch(() => {});
    }
  }

  await plugin.persist?.().catch(() => {});
}

/**
 * Resolve `remote_delete_local_edits` by keeping the user's local edits and uploading
 * the note as a brand-new Google Drive file (stripping stale YAML Drive IDs first via WAL).
 */
async function resolveRemoteDeleteRecreate({ plugin, entry, isFile }) {
  if (!plugin || !entry?.path) throw new Error("Некоректний запис конфлікту.");
  const canWrite = Boolean(plugin.vaultConfig?.pairedCanEdit || plugin.accountIsAdmax);
  if (!canWrite) throw new Error("Ваш акаунт має доступ лише для читання.");

  const file = plugin.app?.vault?.getAbstractFileByPath?.(entry.path);
  const validFile = typeof isFile === "function" ? isFile(file) : Boolean(file && typeof file.path === "string" && !Array.isArray(file.children));
  if (!validFile) throw new Error("Локальний файл не знайдено у Vault.");

  const isMd = /\.(?:md|markdown)$/i.test(file.path);
  let strippedKeys = [];
  if (isMd) {
    const rawText = await plugin.app.vault.read(file);
    const stripped = stripStaleDriveFrontmatter(rawText, entry.fileId || "");
    if (stripped.changed) {
      strippedKeys = stripped.removedKeys;
      plugin.markInternalSyncWrite?.(file.path);
      if (plugin.safeVaultIo && typeof plugin.safeVaultIo.safeVaultWrite === "function") {
        await plugin.safeVaultIo.safeVaultWrite(file, stripped.text, {
          op: "conflict_recreate_strip_yaml",
          reason: "remote_delete_recreate_strip_stale_id",
          fileId: entry.fileId || null,
          textFile: true,
          allowShrink: true,
        });
      } else if (typeof plugin.app.vault.modify === "function") {
        await plugin.app.vault.modify(file, stripped.text);
      }
    }
  }

  await purgeTrackingState(plugin, entry, { clearPendingFolderDelete: true });

  if (typeof plugin.driveClient?.pushSingleFile === "function") {
    const pushRes = await plugin.driveClient.pushSingleFile({
      file,
      baseline: null,
      createBindingRevision: plugin.vaultConfig?.revision || null,
      getShareMeta: typeof plugin.shareMetaForDriveFile === "function"
        ? (p, fid) => plugin.shareMetaForDriveFile(p, fid)
        : null,
      markInternalPath: (mp) => plugin.markInternalSyncWrite?.(mp),
    });
    await plugin.persist?.().catch(() => {});
    return {
      ok: true,
      mode: "recreated",
      fileId: pushRes?.fileId || null,
      version: pushRes?.version || "1",
      status: pushRes?.status || "created",
      strippedKeys,
      triggerDownload: false,
      queuePush: false,
    };
  }

  return {
    ok: true,
    mode: "queued_recreate",
    fileId: null,
    strippedKeys,
    triggerDownload: false,
    queuePush: true,
  };
}

/**
 * Resolve `remote_delete_local_edits` by accepting the Drive deletion:
 * archives the local file first, verifies SHA-256 via safeVaultDelete, and clears tracking.
 */
async function resolveRemoteDeleteAccept({ plugin, entry, archiveLocalCopy, isFile, driveSyncModule }) {
  if (!plugin || !entry?.path) throw new Error("Некоректний запис конфлікту.");
  const file = plugin.app?.vault?.getAbstractFileByPath?.(entry.path);
  const validFile = typeof isFile === "function" ? isFile(file) : Boolean(file && typeof file.path === "string" && !Array.isArray(file.children));
  let backupPath = null;

  if (validFile) {
    if (plugin.liveSession?.file?.path === entry.path) {
      await plugin.detachLiveSession?.().catch(() => {});
    }
    const rawBytes = await plugin.app.vault.readBinary(file);
    const expectedSha256 = await computeSha256(rawBytes, driveSyncModule);
    if (typeof archiveLocalCopy === "function") {
      backupPath = await archiveLocalCopy(entry.path, { removeOriginal: false });
      if (!backupPath) throw new Error("Не вдалося зберегти резервну копію перед видаленням.");
    }
    plugin.markInternalSyncWrite?.(entry.path);
    if (plugin.safeVaultIo && typeof plugin.safeVaultIo.safeVaultDelete === "function") {
      await plugin.safeVaultIo.safeVaultDelete(file, {
        reason: "remote_delete_accept",
        fileId: entry.fileId || null,
        ...(expectedSha256 ? { expectedSha256 } : {}),
      });
    } else if (typeof plugin.app?.vault?.trash === "function") {
      await plugin.app.vault.trash(file, false);
    } else if (typeof plugin.app?.vault?.delete === "function") {
      await plugin.app.vault.delete(file);
    }
  }

  await purgeTrackingState(plugin, entry, { clearPendingFolderDelete: false });
  return {
    ok: true,
    mode: "accepted_remote_delete",
    backupPath,
    removedLocal: validFile,
  };
}

/**
 * Resolve `pending_delete_confirm` or `trash_remote_edited` by confirming deletion on Google Drive.
 */
async function resolveLocalDeleteConfirmDrive({ plugin, entry }) {
  if (!plugin || !entry?.fileId) throw new Error("Відсутній ідентифікатор файлу Google Drive.");
  const canWrite = Boolean(plugin.vaultConfig?.pairedCanEdit || plugin.accountIsAdmax);
  if (!canWrite) throw new Error("Ваш акаунт має доступ лише для читання.");
  if (typeof plugin.driveClient?.trashSingleFile !== "function") {
    throw new Error("Клієнт видалення Google Drive недоступний.");
  }
  if (plugin.liveSession?.file?.path === entry.path) {
    await plugin.detachLiveSession?.().catch(() => {});
  }
  const trashRes = await plugin.driveClient.trashSingleFile({
    fileId: entry.fileId,
    localPath: entry.path || "",
    bindingRevision: entry.bindingRevision || plugin.vaultConfig?.revision || null,
    expectedVersion: entry.remoteVersion || "",
    forceLatestVersion: true,
    markInternalPath: (mp) => plugin.markInternalSyncWrite?.(mp),
  });
  await purgeTrackingState(plugin, entry, { clearPendingFolderDelete: false });
  return {
    ok: true,
    mode: "trashed_drive",
    alreadyTrashed: Boolean(trashRes?.alreadyTrashed),
    fileId: entry.fileId,
  };
}

/**
 * Resolve `pending_delete_confirm` or `trash_remote_edited` by cancelling the pending delete
 * (and any blocking ancestor `delete_folder` op) and restoring the latest file from Google Drive.
 */
async function resolveLocalDeleteRestoreFromDrive({ plugin, entry }) {
  if (!plugin || !entry?.path) throw new Error("Некоректний запис конфлікту.");
  const pathKey = foldPath(entry.path);
  const fileId = String(entry.fileId || "").trim();

  if (Array.isArray(plugin.pendingDriveDeletes)) {
    plugin.pendingDriveDeletes = plugin.pendingDriveDeletes.filter((item) => {
      if (!item) return false;
      if (fileId && item.fileId === fileId) return false;
      if (pathKey && foldPath(item.path) === pathKey) return false;
      return true;
    });
  }
  if (Array.isArray(plugin.pendingFolderOps) && pathKey) {
    plugin.pendingFolderOps = plugin.pendingFolderOps.filter((op) => {
      if (!op || op.kind !== "delete_folder") return true;
      return !isSameOrAncestorFolder(op.path, entry.path);
    });
  }
  plugin._lastSyncedManifestSig = "";
  plugin.invalidateDriveStructureCaches?.();
  await plugin.persist?.().catch(() => {});

  if (fileId && DRIVE_ID_RE.test(fileId) && typeof plugin.driveClient?.pullRemoteFileById === "function") {
    const pullRes = await plugin.driveClient.pullRemoteFileById({
      fileId,
      remotePath: entry.path,
      bindingRevision: entry.bindingRevision || plugin.vaultConfig?.revision || null,
      getShareMeta: typeof plugin.shareMetaForDriveFile === "function"
        ? (p, fid) => plugin.shareMetaForDriveFile(p, fid)
        : null,
      markInternalPath: (mp) => plugin.markInternalSyncWrite?.(mp),
      priority: true,
    });
    if (pullRes?.ok) {
      await plugin.persist?.().catch(() => {});
      return {
        ok: true,
        mode: "restored_single",
        localPath: pullRes.localPath || entry.path,
        version: pullRes.version || null,
        triggerDownload: false,
      };
    }
    if (pullRes?.status === "not_on_drive") {
      return {
        ok: false,
        mode: "not_on_drive",
        message: "Файл уже видалено і на Google Drive — відновлювати немає чого.",
        triggerDownload: false,
      };
    }
  }

  return {
    ok: true,
    mode: "queued_restore",
    triggerDownload: true,
  };
}

module.exports = {
  DELETE_CONFLICT_REASONS,
  stripStaleDriveFrontmatter,
  resolveRemoteDeleteRecreate,
  resolveRemoteDeleteAccept,
  resolveLocalDeleteConfirmDrive,
  resolveLocalDeleteRestoreFromDrive,
};
