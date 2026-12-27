"use strict";

const {
  nfc,
  foldPath,
  canonicalizeRelPath,
  isValidVaultPath,
  isReservedSystemPath,
  isIgnoredLocalFile,
  isLegacyFlightClubSubtree,
  isLegacyRemoteFlightClubPath,
  detectDirectionHomoglyph,
  buildCaseCollisionIndex,
} = require("./paths.cjs");

function toArray(input) {
  if (!input) return [];
  if (input instanceof Map) return [...input.values()];
  if (Array.isArray(input)) return input;
  if (typeof input === "object") return Object.values(input);
  return [];
}

function fastStatMatch(base, local) {
  if (!base || !local) return false;
  const baseSha = base.localSha256 || base.sha256 || null;
  if (baseSha && local.sha256) {
    return baseSha === local.sha256;
  }
  if (Number.isFinite(base.localMtime) && Number.isFinite(base.localSize) &&
      Number.isFinite(local.mtime) && Number.isFinite(local.size)) {
    return base.localMtime === local.mtime && base.localSize === local.size;
  }
  return false;
}

function contentMatchesRemote(local, remote) {
  if (!local || !remote) return false;
  if (local.sha256 && remote.sha256 && local.sha256 === remote.sha256) return true;
  if (local.md5 && remote.md5 && String(local.md5).toLowerCase() === String(remote.md5).toLowerCase()) return true;
  if (local.normSha256 && remote.sha256 && local.normSha256 === remote.sha256) return true;
  return false;
}

function evaluateSafetyGate(plan, { baseCount = 0, localCount = 0, remoteCount = 0, vaultState = "NORMAL", policy = {} } = {}) {
  const maxRemoteDeleteRatio = Number.isFinite(policy.maxRemoteDeleteRatio) ? policy.maxRemoteDeleteRatio : 0.15;
  const maxRemoteDeleteFloor = Number.isFinite(policy.maxRemoteDeleteFloor) ? policy.maxRemoteDeleteFloor : 5;
  const maxLocalDeleteRatio = Number.isFinite(policy.maxLocalDeleteRatio) ? policy.maxLocalDeleteRatio : 0.25;
  const maxLocalDeleteFloor = Number.isFinite(policy.maxLocalDeleteFloor) ? policy.maxLocalDeleteFloor : 10;
  const maxUncapturedMissing = Number.isFinite(policy.maxUncapturedMissing) ? policy.maxUncapturedMissing : 5;
  const allowBulkTrash = Boolean(policy.allowBulkTrash);
  const allowSafetyOverride = Boolean(policy.allowSafetyOverride);

  const remoteDeletes = plan?.remoteDeletes?.length || 0;
  const localDeletes = plan?.localDeletes?.length || 0;
  const folderDeletes = plan?.unconfirmedFolderDeletes?.length || 0;
  const uncapturedMissing = plan?.uncapturedMissing?.length || 0;
  const homoglyphWarnings = Array.isArray(plan?.homoglyphWarnings)
    ? plan.homoglyphWarnings.length
    : (Array.isArray(plan?.warnings) ? plan.warnings.filter((w) => w?.code === "DIRECTION_HOMOGLYPH").length : 0);
  const caseCollisions = Array.isArray(plan?.caseCollisions)
    ? plan.caseCollisions.length
    : (Array.isArray(plan?.conflicts) ? plan.conflicts.filter((c) => c?.reason === "case_collision").length : 0);

  const reasons = [];
  if (vaultState === "EMPTIED_VAULT") {
    reasons.push("EMPTIED_VAULT");
  }
  if (!allowBulkTrash && remoteDeletes > Math.max(maxRemoteDeleteFloor, Math.floor(baseCount * maxRemoteDeleteRatio))) {
    reasons.push("MASS_REMOTE_DELETE");
  }
  if (localDeletes > Math.max(maxLocalDeleteFloor, Math.floor(baseCount * maxLocalDeleteRatio))) {
    reasons.push("MASS_LOCAL_DELETE");
  }
  if (folderDeletes > 0) {
    reasons.push("UNCONFIRMED_NON_EMPTY_FOLDER_DELETE");
  }
  if (uncapturedMissing > maxUncapturedMissing) {
    reasons.push("MASS_UNCAPTURED_MISSING");
  }

  return {
    blocked: reasons.length > 0 && !allowSafetyOverride,
    reasons,
    summary: {
      remoteDeletes,
      localDeletes,
      folderDeletes,
      uncapturedMissing,
      homoglyphWarnings,
      caseCollisions,
      baseCount,
      localCount,
      remoteCount,
    },
  };
}

function planDriveSync({
  baseEntries = [],
  localFiles = [],
  remoteFiles = [],
  remoteFolders = [],
  pendingDeletes = [],
  pendingMoves = [],
  pendingFolderOps = [],
  vaultState = "NORMAL",
  policy = {},
} = {}) {
  const canEdit = policy.canEdit !== false;
  const pushLocal = policy.pushLocal !== false;
  const partialRemote = Boolean(policy.partialRemote);
  const localRoot = canonicalizeRelPath(policy.localRoot || "");
  const remoteStatusById = policy.remoteStatusById instanceof Map ? policy.remoteStatusById : new Map();
  const protectedAmbiguousIds = policy.protectedAmbiguousIds instanceof Set
    ? policy.protectedAmbiguousIds
    : new Set(Array.isArray(policy.protectedAmbiguousIds) ? policy.protectedAmbiguousIds : []);
  const ambiguousFolderPrefixes = (Array.isArray(policy.ambiguousFolders) ? policy.ambiguousFolders : [])
    .map((entry) => foldPath(canonicalizeRelPath(typeof entry === "string" ? entry : (entry?.path || ""))))
    .filter(Boolean);
  const isUnderAmbiguousFolder = (relPath) => {
    if (!ambiguousFolderPrefixes.length) return false;
    const f = foldPath(canonicalizeRelPath(relPath));
    return ambiguousFolderPrefixes.some((pref) => f === pref || f.startsWith(pref + "/"));
  };
  const confirmedFolderDeleteIds = policy.confirmedFolderDeleteIds instanceof Set
    ? policy.confirmedFolderDeleteIds
    : new Set(Array.isArray(policy.confirmedFolderDeleteIds) ? policy.confirmedFolderDeleteIds : []);

  const rawBaseList = toArray(baseEntries);
  const localList = toArray(localFiles)
    .filter((f) => f && typeof f.path === "string" && !isReservedSystemPath(f.path) && !isIgnoredLocalFile(f.path))
    .map((f) => ({ ...f, path: canonicalizeRelPath(f.path), fold: foldPath(canonicalizeRelPath(f.path)) }));
  const rawRemoteList = toArray(remoteFiles)
    .filter((f) => f && f.id && typeof f.path === "string" && isValidVaultPath(nfc(f.path)))
    .map((f) => ({
      ...f,
      path: canonicalizeRelPath(f.path),
      fold: foldPath(canonicalizeRelPath(f.path)),
      version: f.version != null ? String(f.version) : String(f.revision?.version || ""),
      md5: f.md5 || f.revision?.md5Checksum || null,
    }));
  const remoteList = rawRemoteList.filter((f) => !isLegacyRemoteFlightClubPath(f.path, localRoot, rawRemoteList));

  const emptyPlanBase = {
    ops: [],
    pulls: [],
    pushes: [],
    localMoves: [],
    remoteMoves: [],
    remoteDeletes: [],
    localDeletes: [],
    unconfirmedFolderDeletes: [],
    uncapturedMissing: [],
    conflicts: [],
    deferred: [],
    warnings: [],
    adoptCount: 0,
    noopCount: 0,
  };

  if (vaultState === "EMPTIED_VAULT" && !policy.allowSafetyOverride) {
    const safetyGate = evaluateSafetyGate(emptyPlanBase, {
      baseCount: rawBaseList.length,
      localCount: localList.length,
      remoteCount: remoteList.length,
      vaultState,
      policy,
    });
    return {
      ...emptyPlanBase,
      stats: { totalOps: 0, baseCount: rawBaseList.length, localCount: localList.length, remoteCount: remoteList.length },
      safetyGate,
    };
  }

  // In bootstrap states (FRESH, COPIED_VAULT, IDB_EVICTED), ignore any stale base or delete queue so nothing is deleted!
  const bootstrapMode = vaultState === "FRESH" || vaultState === "COPIED_VAULT" || vaultState === "IDB_EVICTED";
  const baseList = bootstrapMode ? [] : rawBaseList
    .filter((b) => b && b.fileId && (b.relPath || b.localPath))
    .map((b) => {
      const p = canonicalizeRelPath(b.relPath || b.localPath);
      return { ...b, relPath: p, fold: foldPath(p), version: b.version != null ? String(b.version) : "" };
    });

  // Homoglyph warnings on top-level direction folders.
  const warnings = [];
  const seenDirs = new Set();
  for (const item of [...remoteFolders, ...localList, ...remoteList]) {
    const top = canonicalizeRelPath(item?.path || "").split("/")[0];
    if (!top || seenDirs.has(top)) continue;
    seenDirs.add(top);
    const hg = detectDirectionHomoglyph(top);
    if (hg.hasHomoglyph) warnings.push({ code: "DIRECTION_HOMOGLYPH", folder: top, canonicalLetter: hg.canonicalLetter, message: hg.warning });
  }

  // Case-fold collision detection.
  const localCol = buildCaseCollisionIndex(localList.map((f) => f.path));
  const remoteCol = buildCaseCollisionIndex(remoteList.map((f) => f.path));
  const collidedFolds = new Set([
    ...localCol.collisions.map((c) => c.key),
    ...remoteCol.collisions.map((c) => c.key),
  ]);

  const baseById = new Map(baseList.map((b) => [b.fileId, b]));
  const baseByFold = new Map(baseList.map((b) => [b.fold, b]));
  const localByFold = new Map();
  const localByEmbeddedId = new Map();
  const localByMd5 = new Map();
  for (const l of localList) {
    if (collidedFolds.has(l.fold)) continue;
    localByFold.set(l.fold, l);
    if (l.embeddedFileId) {
      const bucket = localByEmbeddedId.get(l.embeddedFileId) || [];
      bucket.push(l);
      localByEmbeddedId.set(l.embeddedFileId, bucket);
    }
    if (l.md5) {
      const k = String(l.md5).toLowerCase();
      const bucket = localByMd5.get(k) || [];
      bucket.push(l);
      localByMd5.set(k, bucket);
    }
  }
  const remoteById = new Map();
  const remoteByFold = new Map();
  for (const r of remoteList) {
    if (collidedFolds.has(r.fold)) continue;
    remoteById.set(r.id, r);
    remoteByFold.set(r.fold, r);
  }

  const pendingDeleteById = new Map();
  if (!bootstrapMode) {
    for (const d of pendingDeletes || []) {
      if (d?.fileId) pendingDeleteById.set(String(d.fileId), d);
    }
  }
  const pendingMoveById = new Map();
  if (!bootstrapMode) {
    for (const m of pendingMoves || []) {
      if (m?.fileId && m?.newPath) pendingMoveById.set(String(m.fileId), m);
    }
  }

  const pulls = [];
  const pushes = [];
  const localMoves = [];
  const remoteMoves = [];
  const remoteDeletes = [];
  const localDeletes = [];
  const unconfirmedFolderDeletes = [];
  const uncapturedMissing = [];
  const conflicts = [];
  const deferred = [];
  let adoptCount = 0;
  let noopCount = 0;

  for (const col of [...localCol.collisions, ...remoteCol.collisions]) {
    conflicts.push({ action: "conflict", reason: "case_collision", key: col.key, paths: col.paths });
  }
  const caseCollisions = conflicts.filter((c) => c.reason === "case_collision");
  const homoglyphWarnings = warnings.filter((w) => w.code === "DIRECTION_HOMOGLYPH");

  // Inspect folder delete ops for unconfirmed non-empty folder deletions!
  const confirmedDeleteFolderFolds = [];
  if (!bootstrapMode) {
    for (const fop of pendingFolderOps || []) {
      if (!fop || typeof fop !== "object") continue;
      const isDel = fop.kind === "delete_folder" || fop.op === "trash_folder";
      if (!isDel) continue;
      const folderPath = canonicalizeRelPath(fop.path || "");
      const folderFold = foldPath(folderPath);
      const hasRemoteChildren = remoteList.some((r) => r.fold === folderFold || r.fold.startsWith(folderFold + "/"));
      const isConfirmed = Boolean(fop.confirmed || policy.allowBulkTrash || (fop.folderId && confirmedFolderDeleteIds.has(fop.folderId)));
      if ((hasRemoteChildren || fop.onlyIfEmpty === false) && !isConfirmed) {
        unconfirmedFolderDeletes.push({ action: "folder_delete_blocked", folderId: fop.folderId || null, path: folderPath, hasRemoteChildren });
      } else if (isConfirmed && folderFold) {
        confirmedDeleteFolderFolds.push(folderFold);
      }
    }
  }

  const handledFileIds = new Set();
  const claimedLocalFolds = new Set();
  const claimedRemoteFolds = new Set();

  // Phase A: Rename / Move resolution keyed by driveFileId (NEVER counted as delete+create!).
  for (const base of baseList) {
    if (collidedFolds.has(base.fold)) continue;
    const remote = remoteById.get(base.fileId);
    if (!remote) continue;

    // A1: Remote moved/renamed this fileId while local copy still sits at old base path.
    if (remote.fold !== base.fold) {
      const localAtOld = localByFold.get(base.fold);
      const localAtNew = localByFold.get(remote.fold);
      if (localAtOld && !localAtNew) {
        const localChanged = !fastStatMatch(base, localAtOld);
        const remoteContentChanged = remote.version !== base.version;
        localMoves.push({ action: "local_move", fileId: remote.id, from: localAtOld.path, to: remote.path, remote });
        if (localChanged && remoteContentChanged) {
          conflicts.push({ action: "conflict_merge", fileId: remote.id, path: remote.path, local: localAtOld, remote, base });
        } else if (remoteContentChanged) {
          pulls.push({ action: "pull_update", fileId: remote.id, path: remote.path, remote, base });
        } else if (localChanged && canEdit && pushLocal) {
          pushes.push({ action: "push_update", fileId: remote.id, path: remote.path, local: localAtOld, remote, base });
        }
        handledFileIds.add(remote.id);
        claimedLocalFolds.add(base.fold);
        claimedLocalFolds.add(remote.fold);
        claimedRemoteFolds.add(remote.fold);
        continue;
      }
    }

    // A2: Local moved/renamed this fileId (explicit pendingMove, embedded drive_url ID, or unique MD5 match) while Drive path unchanged.
    if (remote.fold === base.fold && !localByFold.has(base.fold)) {
      let targetLocal = null;
      const pm = pendingMoveById.get(base.fileId);
      if (pm) {
        const cand = localByFold.get(foldPath(canonicalizeRelPath(pm.newPath)));
        if (cand && !claimedLocalFolds.has(cand.fold) && !remoteByFold.has(cand.fold)) targetLocal = cand;
      }
      if (!targetLocal) {
        const emb = (localByEmbeddedId.get(base.fileId) || []).filter((l) => !claimedLocalFolds.has(l.fold) && !remoteByFold.has(l.fold));
        if (emb.length === 1) targetLocal = emb[0];
      }
      if (!targetLocal && remote.md5) {
        const md5Hits = (localByMd5.get(String(remote.md5).toLowerCase()) || []).filter((l) => !claimedLocalFolds.has(l.fold) && !remoteByFold.has(l.fold) && !baseByFold.has(l.fold));
        if (md5Hits.length === 1) targetLocal = md5Hits[0];
      }
      if (targetLocal && !isLegacyFlightClubSubtree(targetLocal.path, localRoot, rawRemoteList)) {
        if (canEdit && pushLocal) {
          const localChanged = !fastStatMatch(base, targetLocal);
          const remoteChanged = remote.version !== base.version;
          // Move-Version Atomicity invariant: only advance base.version on remote_move if Drive had no unpulled content edit!
          remoteMoves.push({ action: "remote_move", fileId: remote.id, from: remote.path, to: targetLocal.path, advanceVersion: !remoteChanged, local: targetLocal, remote, base });
          if (localChanged && remoteChanged) {
            conflicts.push({ action: "conflict_merge", fileId: remote.id, path: targetLocal.path, local: targetLocal, remote, base });
          } else if (localChanged) {
            pushes.push({ action: "push_update", fileId: remote.id, path: targetLocal.path, local: targetLocal, remote, base });
          } else if (remoteChanged) {
            pulls.push({ action: "pull_update", fileId: remote.id, path: targetLocal.path, remote, base });
          }
        } else {
          deferred.push({ action: "deferred", fileId: remote.id, path: targetLocal.path, reason: "read_only_move" });
        }
        handledFileIds.add(remote.id);
        claimedLocalFolds.add(targetLocal.fold);
        claimedRemoteFolds.add(remote.fold);
        continue;
      }
    }
  }

  // Phase B: Reconcile all remaining remote files against base & local.
  for (const remote of remoteList) {
    if (collidedFolds.has(remote.fold) || handledFileIds.has(remote.id)) continue;
    const base = baseById.get(remote.id) || null;
    const local = claimedLocalFolds.has(remote.fold) ? null : (localByFold.get(remote.fold) || null);
    if (local) claimedLocalFolds.add(local.fold);
    claimedRemoteFolds.add(remote.fold);
    handledFileIds.add(remote.id);

    if (!base && !local) {
      pulls.push({ action: "pull_new", fileId: remote.id, path: remote.path, remote });
      continue;
    }

    if (!base && local) {
      if (contentMatchesRemote(local, remote)) {
        adoptCount++;
      } else {
        conflicts.push({ action: "conflict_merge", fileId: remote.id, path: remote.path, local, remote, base: null, reason: "untracked_divergence" });
      }
      continue;
    }

    if (base && !local) {
      const delIntent = pendingDeleteById.get(remote.id);
      const remoteChanged = remote.version !== base.version;
      if (delIntent) {
        if (remoteChanged) {
          conflicts.push({ action: "conflict_delete_vs_edit", fileId: remote.id, path: remote.path, remote, base, delIntent });
        } else if (canEdit && pushLocal) {
          remoteDeletes.push({ action: "remote_delete", fileId: remote.id, path: remote.path, remote, base, delIntent });
        } else {
          deferred.push({ action: "deferred", fileId: remote.id, path: remote.path, reason: "read_only_delete" });
        }
      } else if (remoteChanged) {
        pulls.push({ action: "pull_update", fileId: remote.id, path: remote.path, remote, base, reason: "restored_remote_edit" });
      } else if (confirmedDeleteFolderFolds.some((f) => remote.fold === f || remote.fold.startsWith(f + "/"))) {
        deferred.push({ action: "deferred", fileId: remote.id, path: remote.path, reason: "confirmed_folder_delete" });
      } else {
        // Uncaptured missing local file: NEVER auto-trash; track separately so Safety Gate catches bulk anomalies!
        uncapturedMissing.push({ action: "uncaptured_missing_local", fileId: remote.id, path: remote.path, remote, base });
        deferred.push({ action: "deferred", fileId: remote.id, path: remote.path, reason: "uncaptured_missing_local" });
      }
      continue;
    }

    // base && local && remote
    const localChanged = !fastStatMatch(base, local);
    const remoteChanged = remote.version !== base.version;
    if (!localChanged && !remoteChanged) {
      noopCount++;
    } else if (!localChanged && remoteChanged) {
      pulls.push({ action: "pull_update", fileId: remote.id, path: remote.path, remote, base });
    } else if (localChanged && !remoteChanged) {
      if (canEdit && pushLocal) {
        pushes.push({ action: "push_update", fileId: remote.id, path: remote.path, local, remote, base });
      } else {
        deferred.push({ action: "deferred", fileId: remote.id, path: remote.path, reason: "read_only_edit" });
      }
    } else {
      conflicts.push({ action: "conflict_merge", fileId: remote.id, path: remote.path, local, remote, base, reason: "both_modified" });
    }
  }

  // Phase C: Base entries missing from remote manifest (deleted remotely vs ACL/policy excluded vs partial).
  for (const base of baseList) {
    if (handledFileIds.has(base.fileId) || collidedFolds.has(base.fold)) continue;
    const local = claimedLocalFolds.has(base.fold) ? null : (localByFold.get(base.fold) || null);
    if (local) claimedLocalFolds.add(local.fold);
    if (!local) continue;
    if (partialRemote) {
      deferred.push({ action: "deferred", fileId: base.fileId, path: local.path, reason: "partial_remote_listing" });
      continue;
    }
    if (protectedAmbiguousIds.has(base.fileId)) {
      deferred.push({ action: "deferred", fileId: base.fileId, path: local.path, reason: "ambiguous_remote_folder" });
      continue;
    }
    const serverStatus = remoteStatusById.get(base.fileId);
    if (serverStatus === "policy_excluded" || serverStatus === "present") {
      deferred.push({ action: "deferred", fileId: base.fileId, path: local.path, reason: serverStatus });
      continue;
    }
    localDeletes.push({
      action: "local_delete",
      fileId: base.fileId,
      path: local.path,
      local,
      base,
      verifiedRemoteGone: serverStatus === "trashed" || serverStatus === "not_found",
    });
  }

  // Phase D: Brand-new local files not in base or remote.
  for (const local of localList) {
    if (collidedFolds.has(local.fold) || claimedLocalFolds.has(local.fold)) continue;
    if (isLegacyFlightClubSubtree(local.path, localRoot, rawRemoteList)) {
      deferred.push({ action: "deferred", fileId: null, path: local.path, reason: "legacy_flightclub_guarded" });
      continue;
    }
    if (isUnderAmbiguousFolder(local.path)) {
      deferred.push({ action: "deferred", fileId: null, path: local.path, reason: "ambiguous_remote_folder" });
      continue;
    }
    if (!isValidVaultPath(nfc(local.path))) {
      deferred.push({ action: "deferred", fileId: null, path: local.path, reason: "invalid_path" });
      continue;
    }
    if (canEdit && pushLocal) {
      pushes.push({ action: "push_new", fileId: null, path: local.path, local });
    } else {
      deferred.push({ action: "deferred", fileId: null, path: local.path, reason: "read_only_new" });
    }
  }

  const ops = [
    ...localMoves,
    ...remoteMoves,
    ...pulls,
    ...pushes,
    ...remoteDeletes,
    ...localDeletes,
    ...conflicts,
  ];

  const plan = {
    ops,
    pulls,
    pushes,
    localMoves,
    remoteMoves,
    remoteDeletes,
    localDeletes,
    unconfirmedFolderDeletes,
    uncapturedMissing,
    conflicts,
    deferred,
    warnings,
    homoglyphWarnings,
    caseCollisions,
    adoptCount,
    noopCount,
    stats: {
      totalOps: ops.length,
      baseCount: baseList.length,
      localCount: localList.length,
      remoteCount: remoteList.length,
    },
  };

  plan.safetyGate = evaluateSafetyGate(plan, {
    baseCount: baseList.length,
    localCount: localList.length,
    remoteCount: remoteList.length,
    vaultState,
    policy,
  });

  return plan;
}

module.exports = {
  planDriveSync,
  evaluateSafetyGate,
};
